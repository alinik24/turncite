"""Opt-in Windows WASAPI capture using TurnCite's existing source lanes."""
from __future__ import annotations

import argparse
import asyncio
import audioop
from collections import deque
import json
import queue
import shutil
from threading import Event
from urllib.parse import quote

import httpx
from websockets.asyncio.client import connect

RATE = 16000
RING_BYTES = RATE * 2 * 60


class PCMWindow:
    """Keep the most recent 60 seconds of mono PCM16 in memory only."""

    def __init__(self):
        self.chunks = deque()
        self.size = 0

    def append(self, chunk):
        if not chunk:
            return
        self.chunks.append(chunk)
        self.size += len(chunk)
        while self.size > RING_BYTES:
            excess = self.size - RING_BYTES
            first = self.chunks.popleft()
            dropped = min(excess, len(first))
            self.size -= dropped
            if dropped < len(first):
                self.chunks.appendleft(first[dropped:])

    def snapshot(self):
        return b''.join(self.chunks)


class DeviceLane:
    def __init__(self, audio, api, source):
        self.audio = audio
        self.api = api
        self.source = source
        self.device = self.default_device()
        self.channels = int(self.device['maxInputChannels'])
        if self.channels not in (1, 2):
            raise RuntimeError(f'{source}: expected mono or stereo input')
        self.rate = int(self.device['defaultSampleRate'])
        # Buffer up to 12 seconds of 100 ms PCM callbacks during transient encoder stalls.
        self.frames = queue.Queue(maxsize=120)
        self.failed = Event()
        self.ring = PCMWindow()
        self.resample_state = None
        self.pcm_bytes = 0

    def default_device(self):
        if self.source == 'system':
            return self.audio.get_default_wasapi_loopback()
        wasapi = self.audio.get_host_api_info_by_type(self.api.paWASAPI)
        return self.audio.get_device_info_by_index(wasapi['defaultInputDevice'])

    def callback(self, data, frame_count, time_info, status):
        if status & self.api.paInputOverflow:
            self.failed.set()
            return None, self.api.paAbort
        try:
            self.frames.put_nowait(data)
        except queue.Full:
            self.failed.set()
            return None, self.api.paAbort
        return None, self.api.paContinue

    def stream(self):
        return self.audio.open(format=self.api.paInt16, channels=self.channels,
                               rate=self.rate, input=True, start=False,
                               input_device_index=int(self.device['index']),
                               frames_per_buffer=max(1, self.rate // 10),
                               stream_callback=self.callback)

    def convert(self, data):
        if self.channels == 2:
            data = audioop.tomono(data, 2, .5, .5)
        pcm, self.resample_state = audioop.ratecv(
            data, 2, 1, self.rate, RATE, self.resample_state)
        self.ring.append(pcm)
        self.pcm_bytes += len(pcm)
        return pcm


async def receive_messages(socket, source, configured, flushed, capture=None):
    async for raw in socket:
        message = json.loads(raw)
        if message.get('type') == 'capture' and capture is not None:
            capture['id'] = message['capture_id']
        elif message.get('type') == 'config':
            if message.get('useAudioWorklet'):
                raise RuntimeError('This speech endpoint requires raw PCM; select its encoded-audio mode')
            configured.set()
        elif message.get('type') == 'ready_to_stop':
            flushed.set()
            return
        elif message.get('type') == 'error' or message.get('status') == 'error':
            raise RuntimeError(f'{source}: speech service rejected capture')
    raise RuntimeError(f'{source}: disconnected before final transcript flush')


async def request_refinement(lane, meeting, port, capture_id, model, start, pcm):
    url = f'http://127.0.0.1:{port}/api/meetings/{quote(meeting, safe="")}/captures/{quote(capture_id, safe="")}/refine'
    try:
        async with httpx.AsyncClient(timeout=100, follow_redirects=False, trust_env=False) as client:
            response = await client.post(url, params={'key': model, 'start_ms': start // 32},
                                         content=pcm, headers={'Content-Type': 'application/octet-stream'})
            response.raise_for_status()
        print(f'{lane.source}: audio-backed alternative saved for review', flush=True)
    except (httpx.HTTPError, ValueError):
        print(f'{lane.source}: refinement unavailable; live capture continues', flush=True)


async def run_lane(lane, meeting, port, stop, refinement_model=None):
    url = f'ws://127.0.0.1:{port}/asr/{quote(meeting, safe="")}?source={lane.source}'
    async with connect(url, proxy=None, open_timeout=10, close_timeout=5) as socket:
        configured, flushed = asyncio.Event(), asyncio.Event()
        capture = {}
        receiver = asyncio.create_task(receive_messages(socket, lane.source, configured, flushed, capture))
        encoder = None
        stream = None
        refinement = None
        last_refined_end = 0
        try:
            async with asyncio.timeout(30):
                while not configured.is_set():
                    if receiver.done():
                        await receiver
                        raise RuntimeError('speech service stopped before capture')
                    await asyncio.sleep(.05)
            if stop.is_set():
                return
            encoder = await asyncio.create_subprocess_exec(
                'ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 's16le', '-ar', str(RATE),
                '-ac', '1', '-i', 'pipe:0', '-c:a', 'libopus', '-application', 'voip',
                '-flush_packets', '1', '-cluster_time_limit', '250', '-f', 'webm', 'pipe:1',
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            )

            async def send_encoded():
                while chunk := await encoder.stdout.read(16384):
                    await socket.send(chunk)

            async def feed():
                nonlocal stream, refinement, last_refined_end
                stream = lane.stream()
                stream.start_stream()
                window = 45 * RATE * 2
                settle = 5 * RATE * 2
                next_start = 0
                print(f'{lane.source}: recording', flush=True)
                try:
                    while not stop.is_set():
                        if lane.failed.is_set() or not stream.is_active():
                            raise RuntimeError(f'{lane.source}: input interrupted or audio overrun')
                        if int(lane.default_device()['index']) != int(lane.device['index']):
                            raise RuntimeError(f'{lane.source}: default device changed; restart capture')
                        try:
                            data = await asyncio.to_thread(lane.frames.get, True, .25)
                        except queue.Empty:
                            continue
                        encoder.stdin.write(lane.convert(data))
                        await encoder.stdin.drain()
                        if refinement_model and 'id' in capture and lane.pcm_bytes >= next_start + window + settle:
                            # Leave five seconds for the fast decoder to settle.
                            # Do not let a slow refinement call back up the audio stream.
                            if refinement is None or refinement.done():
                                snapshot = lane.ring.snapshot()
                                offset = next_start - (lane.pcm_bytes - len(snapshot))
                                pcm = snapshot[offset:offset + window] if offset >= 0 else b''
                                if len(pcm) == window:
                                    refinement = asyncio.create_task(request_refinement(
                                        lane, meeting, port, capture['id'], refinement_model, next_start, pcm))
                                    last_refined_end = next_start + window
                            else:
                                print(f'{lane.source}: refinement still running; skipped one window', flush=True)
                            next_start += window
                    stream.stop_stream()
                    if lane.failed.is_set():
                        raise RuntimeError(f'{lane.source}: input overrun during shutdown')
                    while not lane.frames.empty():
                        encoder.stdin.write(lane.convert(lane.frames.get_nowait()))
                        await encoder.stdin.drain()
                    encoder.stdin.close()
                finally:
                    stream.close()
                    stream = None

            feeder = asyncio.create_task(feed())
            sender = asyncio.create_task(send_encoded())
            try:
                done, _ = await asyncio.wait((feeder, sender, receiver), return_when=asyncio.FIRST_COMPLETED)
                if receiver in done:
                    await receiver
                    raise RuntimeError('speech service completed before capture stopped')
                if sender in done and feeder not in done:
                    await sender
                    raise RuntimeError('audio encoder stopped before capture ended')
                await feeder
                async with asyncio.timeout(30):
                    await sender
                    if await encoder.wait():
                        raise RuntimeError('audio encoder failed')
                    await socket.send(b'')
                async with asyncio.timeout(130):
                    await receiver
                if not flushed.is_set():
                    raise RuntimeError('missing final transcript acknowledgement')
                print(f'{lane.source}: final transcript flushed', flush=True)
                if refinement is not None:
                    await refinement
                # The last 30–60 seconds may never reach the live window plus
                # settle delay. Refine them after the primary transcript flush.
                # At least ten seconds must be new to avoid duplicate reviews.
                if (refinement_model and 'id' in capture and lane.pcm_bytes >= 30 * RATE * 2
                        and lane.pcm_bytes - last_refined_end >= 10 * RATE * 2):
                    snapshot = lane.ring.snapshot()
                    oldest = lane.pcm_bytes - len(snapshot)
                    end = lane.pcm_bytes - lane.pcm_bytes % 32
                    start = max(last_refined_end, oldest)
                    start += (-start) % 32
                    if end - start < 30 * RATE * 2:
                        start = end - 30 * RATE * 2
                    if start >= oldest:
                        await request_refinement(lane, meeting, port, capture['id'], refinement_model,
                                                 start, snapshot[start-oldest:end-oldest])
                return True
            finally:
                for task in (feeder, sender):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(feeder, sender, return_exceptions=True)
        finally:
            receiver.cancel()
            await asyncio.gather(receiver, return_exceptions=True)
            if refinement is not None and not refinement.done():
                refinement.cancel()
                await asyncio.gather(refinement, return_exceptions=True)
            if stream is not None:
                stream.close()
            if encoder is not None and encoder.returncode is None:
                encoder.kill()
                await encoder.communicate()


async def capture(args):
    import pyaudiowpatch as api

    if not shutil.which('ffmpeg'):
        raise RuntimeError('FFmpeg is required on PATH')
    stop = asyncio.Event()
    with api.PyAudio() as audio:
        lanes = [DeviceLane(audio, api, source) for source in args.source]
        print('Recording requires participant consent. Press Enter to stop and save final words.', flush=True)
        loop = asyncio.get_running_loop()
        # A daemon thread keeps cancellation from hanging on a blocking console read.
        from threading import Thread
        def wait_for_stop():
            try:
                input()
            except EOFError:
                pass
            if not loop.is_closed():
                loop.call_soon_threadsafe(stop.set)
        Thread(target=wait_for_stop, daemon=True).start()
        async with asyncio.TaskGroup() as group:
            for lane in lanes:
                group.create_task(run_lane(lane, args.meeting, args.port, stop, args.refinement_model))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--meeting', required=True, help='Existing consented meeting ID')
    parser.add_argument('--port', type=int, default=8765, choices=range(1, 65536), metavar='PORT')
    parser.add_argument('--source', choices=('microphone', 'system'), action='append')
    parser.add_argument('--consent-confirmed', action='store_true', required=True)
    parser.add_argument('--refinement-model', help='Optional approved, recently probed timestamped STT model key')
    args = parser.parse_args()
    args.source = list(dict.fromkeys(args.source or ['microphone', 'system']))
    asyncio.run(capture(args))


if __name__ == '__main__':
    main()
