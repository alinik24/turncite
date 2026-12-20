"""Controlled acoustic duplex replay: real AMI audio, controlled slides, local bilingual voices."""
import argparse
import asyncio
import audioop
import io
import json
import os
import queue
import socket
import time
import wave
from pathlib import Path

import httpx
import uvicorn

from meeting_stack.app import create_app
from meeting_stack.config import Registry
from meeting_stack.transport import ModelClient, record_probe
from meeting_stack.voice import local_voice
from scripts.replay_hybrid import RecordedLane, pcm
from scripts.native_capture import RATE, run_lane


class DuplexLane(RecordedLane):
    def __init__(self, source):
        super().__init__(source, b'')
        self.pending = bytearray()
        self.frames = queue.Queue(maxsize=120)

    def enqueue(self, data):
        self.pending.extend(data)

    async def feed_recording(self):
        block = RATE * 2 // 10
        while self.active:
            await asyncio.sleep(.1)
            data = bytes(self.pending[:block]); del self.pending[:block]
            try:
                self.frames.put_nowait(data.ljust(block,b'\0'))
            except Exception:
                self.failed.set(); return


def audio_pcm(wav):
    with wave.open(io.BytesIO(wav), 'rb') as source:
        frames = source.readframes(source.getnframes())
        width, channels, rate = source.getsampwidth(),source.getnchannels(),source.getframerate()
    if channels == 2:
        frames = audioop.tomono(frames,width,.5,.5)
    if width != 2:
        frames = audioop.lin2lin(frames,width,2)
    return audioop.ratecv(frames,2,1,rate,RATE,None)[0]


async def run(args):
    base = args.fixtures_dir
    registry = Registry()
    registry.runtime.update(asr_backend='wlk',automatic_research=True,automatic_vision=True,
                            research_settle_seconds=2,voice_invocation_settle_seconds=.8)
    keys = [(registry.runtime['native_refinement_model'],'stt'),(registry.runtime['vision_model'],'chat'),(registry.runtime['research_model'],'chat')]
    model = ModelClient(registry)
    for key, capability in keys:
        result = await model.probe(key,capability=capability,fixture=base/'microphone.wav',timeout=60)
        record_probe(registry.state,result)
        if not result['ok']: raise RuntimeError(f'Probe failed: {capability} {result.get("error")}')
    await model.close()
    app = create_app(registry)
    listener=socket.socket();listener.bind(('127.0.0.1',0));listener.listen(128)
    port=listener.getsockname()[1]
    server=uvicorn.Server(uvicorn.Config(app,host='127.0.0.1',port=port,log_level='warning',access_log=False))
    serving=asyncio.create_task(server.serve(sockets=[listener]))
    stop=asyncio.Event();tasks=[];report={'scenario':'public AMI ES2004a with controlled local TTS call-on and system-lane playback'}
    mid=None;store=app.state.store
    mic,system=DuplexLane('microphone'),DuplexLane('system')
    async def wait(predicate,seconds):
        async with asyncio.timeout(seconds):
            while not predicate():
                for task in tasks:
                    if task.done() and task.exception(): await task
                await asyncio.sleep(.2)
        return predicate()
    try:
        await wait(lambda:server.started,30)
        async with httpx.AsyncClient(base_url=f'http://127.0.0.1:{port}',trust_env=False,timeout=60) as client:
            create=await client.post('/api/meetings',json={'title':'AMI controlled duplex voice acceptance','allowed_providers':sorted({registry.model(k)['provider'] for k,_ in keys}),'capture_consent_confirmed':True,'processing_consent_confirmed':True})
            create.raise_for_status();mid=create.json()['id'];start=time.monotonic()
            mic.enqueue(pcm(base/'microphone.wav')[:25*RATE*2]);system.enqueue(pcm(base/'system.wav')[:25*RATE*2])
            tasks=[asyncio.create_task(run_lane(lane,mid,port,stop,keys[0][0])) for lane in (mic,system)]
            await wait(lambda: mic.active and system.active,30)
            for name in ('screen','camera'):
                r=await client.post(f'/api/meetings/{mid}/visual/{name}',content=(base/f'{name}1.jpg').read_bytes(),headers={'content-type':'image/jpeg','x-store-observation':'1','x-view-id':f'duplex-{name}'})
                r.raise_for_status()
            await wait(lambda: not mic.pending and not system.pending,55)
            async def wake(language,text):
                wav,duration=await local_voice(text,language)
                mic.enqueue(audio_pcm(wav));print(f'{language} acoustic invocation queued ({duration}ms)',flush=True)
                return time.monotonic()
            def reply(language):
                return next((r for r in reversed(store.objects(mid,'review')) if r.get('addressed_segment_id') and r.get('reply_language')==language),None)
            async def play(item):
                response=await client.post(f'/api/meetings/{mid}/voice-playback',json={'review_id':item['id']});response.raise_for_status()
                playback=response.headers['x-voice-playback-id'];audio=audio_pcm(response.content)
                system.enqueue(audio)
                print('Assistant WAV entered system lane',len(audio)/(RATE*2),'s',flush=True)
                return playback,len(audio)/(RATE*2)
            async def finish(playback,status='completed'):
                r=await client.post(f'/api/meetings/{mid}/voice-playback/{playback}/finish',json={'status':status});r.raise_for_status()
            en_time=await wake('en','TurnCite, how can we test this idea with older adults?')
            try: item=await wait(lambda:reply('en'),35);report['english_primary']=True
            except TimeoutError:
                report['english_primary']=False;await wake('en','Hey assistant, how can we test this idea with older adults?');item=await wait(lambda:reply('en'),50)
            report['english_latency']=round(time.monotonic()-en_time,2);print('English',item['body'],flush=True)
            playback,play_seconds=await play(item)
            await asyncio.sleep(min(2,play_seconds/3))
            de_time=await wake('de','Hallo Assistent, wie können wir diese Idee mit älteren Menschen überprüfen?')
            report['german_question_overlapped_english_playback']=bool(system.pending)
            # English playback remains on the system input while the German question enters the microphone.
            await wait(lambda:not system.pending,120);await finish(playback)
            try:item=await wait(lambda:reply('de'),35);report['german_primary']=True
            except TimeoutError:
                report['german_primary']=False;await wake('de','TurnCite, wie können wir diese Idee mit älteren Menschen überprüfen?');item=await wait(lambda:reply('de'),50)
            report['german_latency']=round(time.monotonic()-de_time,2);print('German',item['body'],flush=True)
            playback,play_seconds=await play(item)
            await asyncio.sleep(min(2,play_seconds/3))
            await wake('de','Hallo Assistent, bitte hör auf zu sprechen.')
            try:await wait(lambda:any(j.get('command')=='voice_interrupt' for j in store.objects(mid,'job')),20);report['stop_primary']=True
            except TimeoutError:
                report['stop_primary']=False;await wake('en','Hey assistant, stop speaking.')
                try:await wait(lambda:any(j.get('command')=='voice_interrupt' for j in store.objects(mid,'job')),25)
                except TimeoutError:pass
            report['voice_interruption']=any(j.get('command')=='voice_interrupt' for j in store.objects(mid,'job'))
            report['stop_before_output_end']=bool(report['voice_interruption'] and system.pending)
            if report['voice_interruption']:system.pending.clear();await finish(playback,'cancelled')
            else:await wait(lambda:not system.pending,100);await finish(playback)
            r=await client.post(f'/api/meetings/{mid}/agents/research',json={'request':'Connect the older adult remote control brainstorm to scientific literature and propose a practical evaluation.','public_web':True,'public_query':'older adults television remote control usability experiment'});r.raise_for_status();job=r.json()
            await wait(lambda:store.get(job['id'],'job')['status'] not in ('running','queued'),90)
            report['elapsed']=round(time.monotonic()-start,2)
            report['passed']=bool(report['voice_interruption'])
    except Exception as exc:
        report['passed']=False;report['error']=repr(exc);print('Gate failed',repr(exc),flush=True)
    finally:
        stop.set()
        if tasks:
            try:results=await asyncio.wait_for(asyncio.gather(*tasks,return_exceptions=True),170);report['capture_results']=[str(x) for x in results]
            except Exception as exc:report['capture_results']=[repr(exc)]
        if mid:
            report.update(transcript=store.transcript(mid),jobs=store.objects(mid,'job'),reviews=store.objects(mid,'review'),playbacks=store.objects(mid,'voice_playback'),visual=store.objects(mid,'visual_observation'),captures=store.objects(mid,'capture'))
        transcript = report.get('transcript', [])
        reviews = report.get('reviews', [])
        visual = report.get('visual', [])
        captures = report.get('captures', [])
        report['checks'] = {
            'both_capture_lanes_flushed': len(captures)==2 and all(c.get('completed') for c in captures),
            'both_languages_replied': all(any(r.get('addressed_segment_id') and r.get('reply_language')==language
                                             and r.get('input_segment_revisions') for r in reviews) for language in ('en','de')),
            'simultaneous_question_and_playback': bool(report.get('german_question_overlapped_english_playback')),
            'local_voices_played': {p.get('language') for p in report.get('playbacks',[])} == {'en','de'},
            'interruption_before_output_end': bool(report.get('stop_before_output_end')),
            'echo_attributed': any(r.get('source',{}).get('assistant_playback_id') for r in transcript),
            'both_visual_lanes_interpreted': {r.get('capture_source') for r in visual if r.get('source')=='vision_model_draft'} == {'screen','camera'},
            'research_synthesis_with_public_evidence': any(r.get('public_web') and r.get('model_key') and r.get('retrieved_urls') for r in reviews),
        }
        report['passed'] = bool(report.get('passed') and all(report['checks'].values()))
        args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        print(json.dumps({'report':str(args.output),'checks':report['checks'],'passed':report['passed']}),flush=True)
        server.should_exit=True;await serving
        if not report.get('passed'):raise RuntimeError('Duplex acoustic gate failed; inspect report')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixtures-dir', type=Path, required=True, help='Directory with public microphone.wav, system.wav, screen1.jpg and camera1.jpg')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--public-fixtures-confirmed', action='store_true', required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error('Choose an unused output path')
    state = args.output.with_suffix('.state')
    if state.exists():
        parser.error('Choose a fresh isolated state directory')
    state.mkdir(parents=True)
    os.environ['MEETING_STATE_DIR'] = str(state.resolve())
    asyncio.run(run(args))


if __name__=='__main__':
    main()
