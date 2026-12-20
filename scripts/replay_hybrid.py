"""Controlled hybrid acceptance using real WAVs, visual frames and the existing live capture path."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import queue
import socket
from threading import Event
import time
import wave

import httpx
import uvicorn

from meeting_stack.app import create_app
from meeting_stack.config import Registry
from meeting_stack.transport import ModelClient, record_probe
from scripts.native_capture import DeviceLane, PCMWindow, RATE, run_lane


def pcm(path):
    with wave.open(str(path), 'rb') as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (RATE, 1, 2):
            raise ValueError('Expected 16 kHz mono PCM16 WAV')
        data = audio.readframes(audio.getnframes())
    if not 30 * RATE * 2 <= len(data) <= 60 * RATE * 2:
        raise ValueError('Choose a 30–60 second public recording per lane')
    return data


class RecordedLane(DeviceLane):
    """Inject prerecorded PCM at real-time device callback cadence."""
    def __init__(self, source, data):
        self.source = source
        self.data = data
        self.channels = 1
        self.rate = RATE
        self.device = {'index': 0}
        self.frames = queue.Queue(maxsize=120)
        self.failed = Event()
        self.ring = PCMWindow()
        self.resample_state = None
        self.pcm_bytes = 0
        self.producer = None
        self.active = False

    def default_device(self):
        return self.device

    def stream(self):
        return self

    def start_stream(self):
        self.active = True
        self.producer = asyncio.create_task(self.feed_recording())

    async def feed_recording(self):
        start = time.monotonic()
        chunk_size = RATE * 2 // 10
        for offset in range(0, len(self.data), chunk_size):
            await asyncio.sleep(max(0, start + offset/(RATE*2) - time.monotonic()))
            try:
                self.frames.put_nowait(self.data[offset:offset+chunk_size])
            except queue.Full:
                self.failed.set()
                return

    def is_active(self):
        return self.active

    def stop_stream(self):
        self.active = False

    def close(self):
        self.active = False
        if self.producer and not self.producer.done():
            self.producer.cancel()


async def run(args):
    mic, system = pcm(args.microphone), pcm(args.system)
    length = max(len(mic), len(system))
    lanes = [RecordedLane('microphone', mic.ljust(length, b'\0')),
             RecordedLane('system', system.ljust(length, b'\0'))]
    registry = Registry()
    registry.runtime.update(asr_backend='wlk', automatic_research=True, automatic_vision=True)
    keys = [(registry.runtime.get('native_refinement_model'), 'stt'),
            (registry.runtime.get('vision_model'), 'chat'), (registry.runtime.get('research_model'), 'chat')]
    if any(not key for key, _ in keys):
        raise ValueError('Configure speech refinement, vision and research models first')
    providers = sorted({registry.model(key)['provider'] for key, _ in keys})
    probe_client = ModelClient(registry)
    try:
        for key, kind in keys:
            result = await probe_client.probe(key, capability=kind, fixture=args.microphone, timeout=60)
            record_probe(registry.state, result)
            if not result['ok']:
                raise RuntimeError(f'{kind} probe failed: {result.get("error", "unexpected response")}')
    finally:
        await probe_client.close()

    app = create_app(registry)
    listener = socket.socket(); listener.bind(('127.0.0.1', 0)); listener.listen(128)
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=port, log_level='warning', access_log=False))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    stop = asyncio.Event()
    jobs = []
    try:
        async with asyncio.timeout(25):
            while not server.started:
                if serving.done(): await serving
                await asyncio.sleep(.1)
        async with httpx.AsyncClient(base_url=f'http://127.0.0.1:{port}', trust_env=False, timeout=60) as client:
            response = await client.post('/api/meetings', json={
                'title':'Controlled public-recording hybrid replay', 'allowed_providers':providers,
                'capture_consent_confirmed':True, 'processing_consent_confirmed':True})
            response.raise_for_status(); mid = response.json()['id']
            store = app.state.store
            start = time.monotonic()
            jobs = [asyncio.create_task(run_lane(lane, mid, port, stop, keys[0][0])) for lane in lanes]

            async def submit_frames():
                for index in range(max(len(args.screen), len(args.camera))):
                    await asyncio.sleep(7 if index == 0 else 35)
                    for lane, paths in (('screen', args.screen), ('camera', args.camera)):
                        if index >= len(paths): continue
                        for attempt in range(3):
                            response = await client.post(f'/api/meetings/{mid}/visual/{lane}', content=paths[index].read_bytes(),
                                headers={'content-type':'image/jpeg','x-store-observation':'1','x-view-id':f'replay-{lane}'})
                            if response.status_code != 429 or attempt == 2:
                                break
                            await asyncio.sleep(.5)
                        response.raise_for_status()
                        result = response.json()
                        if not result.get('observation_id') and not result.get('vision_queued'):
                            raise RuntimeError(f'{lane} controlled frame was neither stored nor queued')

            frames = asyncio.create_task(submit_frames())
            jobs.append(frames)
            async with asyncio.timeout(length/(RATE*2)+60):
                while any(lane.pcm_bytes < length for lane in lanes):
                    for task in jobs:
                        if task.done() and task.exception(): await task
                    await asyncio.sleep(.1)
            stop.set()
            async with asyncio.timeout(170):
                results = await asyncio.gather(*jobs)
            if results[:2] != [True, True]: raise RuntimeError('Capture did not flush both lanes')

            deadline = time.monotonic() + 125
            while True:
                observations = store.objects(mid, 'visual_observation')
                reviews = store.objects(mid, 'review')
                captures = store.objects(mid, 'capture')
                vision = [x for x in observations if x.get('source') == 'vision_model_draft']
                refined = [x for x in reviews if x.get('source') == 'audio_backed_refinement']
                research = [x for x in reviews if x.get('source') == 'background_research' and x.get('model_key') == keys[2][0]]
                context_passed = ({x.get('capture_source') for x in vision} == {'screen','camera'}
                                  and len({x['capture_id'] for x in refined}) == 2
                                  and any(x.get('input_segment_revisions') for x in research))
                if context_passed or time.monotonic() >= deadline:
                    break
                await asyncio.sleep(.5)
            rows = store.transcript(mid)
            report = {'elapsed_seconds':round(time.monotonic()-start,3), 'input_seconds':length/(RATE*2),
                      'input_sha256':{source:hashlib.sha256(path.read_bytes()).hexdigest()
                                      for source,path in [('microphone',args.microphone),('system',args.system)]},
                      'captures':[{k:x.get(k) for k in ('id','source_kind','completed','end_reason','offset_ms')} for x in captures],
                      'speech':rows, 'refinements':refined, 'visual_observations':observations,
                      'research':research, 'research_jobs':store.objects(mid,'job')}
            speech_passed = (len(captures)==2 and all(c['completed'] for c in captures)
                             and {x['source_kind'] for x in rows}=={'microphone','system'})
            report['passed'] = bool(speech_passed and context_passed)
            args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
            print(json.dumps({'captures':len(captures),'speech_turns':len(rows),'refined_lanes':len(refined),
                              'vision_lanes':sorted({x.get('capture_source') for x in vision}),
                              'research_drafts':len(research),'elapsed_seconds':report['elapsed_seconds'], 'passed':report['passed']}),flush=True)
            if not report['passed']:
                raise RuntimeError('Hybrid replay acceptance failed; see saved report and isolated state')
    finally:
        stop.set()
        for job in jobs:
            if not job.done():job.cancel()
        await asyncio.gather(*jobs,return_exceptions=True)
        server.should_exit = True
        await serving


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--microphone', type=Path, required=True)
    parser.add_argument('--system', type=Path, required=True)
    parser.add_argument('--screen', type=Path, action='append', required=True)
    parser.add_argument('--camera', type=Path, action='append', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--public-fixtures-confirmed', action='store_true', required=True)
    args = parser.parse_args()
    if args.output.exists(): parser.error('Choose an unused output path')
    state = args.output.with_suffix('.state')
    state.mkdir(exist_ok=True)
    os.environ['MEETING_STATE_DIR'] = str(state)
    asyncio.run(run(args))


if __name__ == '__main__':
    main()
