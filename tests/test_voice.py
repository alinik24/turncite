import asyncio
import time
from types import SimpleNamespace

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from meeting_stack.store import Store
from meeting_stack.voice import invocation, install_voice_routes, playback_echo, playback_echo_sources, partial_interrupt


def test_wake_aliases_and_interruption():
    assert invocation("Turn site, how can we test it?") == ("how can we test it?", "en", False)
    assert invocation("Das klingt gut. TurnCite, wie prüfen wir das?") == ("wie prüfen wir das?", "de", False)
    assert invocation("Turnzeit? Wie können wir das testen?") == ("Wie können wir das testen?", "de", False)
    assert invocation("TurnCite, stopp.") == ("stopp.", "de", True)
    assert invocation("Turn sight please stop") == ("please stop", "en", True)
    assert invocation("Earlier discussion. Burnside. How can we test it?") == ("How can we test it?", "en", False)
    assert invocation("TurnCite, how do we test it? Turnzeit? Wie prüfen wir das?") == ("Wie prüfen wir das?", "de", False)
    assert invocation("Hey assistant, stop.") == ("stop.", "en", True)
    assert invocation("Hallo Assistent, stopp.") == ("stopp.", "de", True)
    assert invocation("Hello assistant! wie können wir diese Idee überprüfen?") == ("wie können wir diese Idee überprüfen?", "de", False)
    assert invocation("TurnCite is a meeting assistant.") is None
    assert invocation("We discussed TurnCite in our meeting.") is None
    assert invocation("Hello assistant, Pop.",expect_stop=True)==("Pop.","en",True)
    assert invocation("Hello assistant, Pop.") is None
    assert invocation("Hallo Assistent, bitte hör auf zu sprechen.")== ("bitte hör auf zu sprechen.","de",True)
    assert invocation("Hallo Assistent! wie können wir") is None


def test_duplex_echo_is_conservative_and_time_bounded():
    utterance = "We should compare the prototypes with five older adults this week."
    playback = {'id':'assistant-1','text':utterance,'start_offset_ms':10000,'expires_offset_ms':20000,'end_offset_ms':16000}
    row = {'start_ms':11000,'end_ms':15000,'text':utterance,'source':{}}
    assert playback_echo(row,[playback]) == 'assistant-1'
    assert playback_echo({**row,'text':utterance+' But add another participant.'},[playback]) is None
    assert playback_echo({**row,'source':{'overlap_frames':4}},[playback]) is None
    assert playback_echo({**row,'start_ms':20000,'end_ms':24000},[playback]) is None
    assert playback_echo({**row,'text':'Five older adults'},[playback]) is None
    playback['text']='We can definitely pilot the idea with older adults begin with a small usability test that targets the ease of use for older adults points from the whiteboard define clear tasks and success metrics recruit a few participants and run a controlled replay session stage one before scaling up'
    echo='We can definitely pilot the idea with older adults begin with a small usability that targets the ease of use for older adults points from the whiteboard define clear tasks and success metrics recruit a few perturbed and run a controlled replace session stage one before scaling up'
    assert playback_echo({**row,'text':echo},[playback]) == 'assistant-1'
    other={'id':'assistant-2','text':'Bitte prüfen wir die Bedienbarkeit anhand von klaren Aufgaben und einem kurzen Interview mit den Teilnehmenden.',
           'start_offset_ms':16100,'expires_offset_ms':22000}
    combined={**row,'source_kind':'system','end_ms':20500,'text':playback['text']+' '+other['text']}
    assert playback_echo_sources(combined,[playback,other])==['assistant-1','assistant-2']
    assert not playback_echo_sources({**combined,'text':combined['text']+' An unrelated human contribution changes the complete design and introduces a new objective.'},[playback,other])


def test_voice_route_provenance_and_capture_continuity(tmp_path):
    async def trial():
        store=Store(tmp_path/'voice.sqlite3');mid='voice-meeting'
        store.put(mid,'meeting',{'title':'Voice', 'started_at':time.time()-1, 'capture_consent_confirmed':True,
                  'processing_consent_confirmed':True,'allowed_providers':['fixture']},mid)
        capture=store.capture(mid,'microphone')['id']; system=store.capture(mid,'system')['id']
        store.ingest(mid,capture,[{'text':'TurnCite, wie prüfen wir das?','start':'0:00:00','end':'0:00:01'}])
        turn=store.transcript(mid)[0]
        answer='Wir sollten fünf ältere Menschen mit zwei Prototypen testen.'
        review=store.put(mid,'review',{'body':answer,'addressed_segment_id':turn['id'],'reply_language':'de',
                        'input_segment_revisions':{turn['id']:turn['revision']},'status':'draft'})
        async def synthesize(text,language):
            assert text==answer and language=='de'
            return b'RIFFsynthetic',3500
        app=FastAPI();install_voice_routes(app,store,SimpleNamespace(publish=lambda _:None),synthesize=synthesize)
        async with AsyncClient(transport=ASGITransport(app=app),base_url='http://127.0.0.1') as client:
            response=await client.post(f'/api/meetings/{mid}/voice-playback',json={'review_id':review['id']})
            assert response.status_code==200 and response.headers['cache-control']=='no-store'
            playback_id=response.headers['x-voice-playback-id']
            store.ingest(mid,system,[{'text':answer,'start':'0:00:00','end':'0:00:02'},
                                    {'text':'Ich möchte außerdem die Kosten messen.','start':'0:00:02','end':'0:00:03'}])
            rows=store.transcript(mid);echo=next(r for r in rows if r['text']==answer)
            assert echo['source']['assistant_playback_id']==playback_id and echo['source']['disputed']
            assert any(r['text'].startswith('Ich möchte') and not r['source'].get('disputed') for r in rows)
            assert not store.get(capture,'capture')['completed'] and not store.get(system,'capture')['completed']
            broker=SimpleNamespace(publish=lambda _:None)
            partial_interrupt(store,broker,mid,capture,'Hallo Assistent, stopp.')
            partial_interrupt(store,broker,mid,capture,'Hallo Assistent, stopp.')
            assert len([j for j in store.objects(mid,'job') if j.get('command')=='voice_interrupt'])==1
            done=await client.post(f'/api/meetings/{mid}/voice-playback/{playback_id}/finish',json={'status':'cancelled'})
            assert done.json()['status']=='cancelled'
            assert store.get(review['id'],'review')['input_segment_revisions']=={turn['id']:1}
            assert len(store.objects(mid,'voice_playback'))==1
    asyncio.run(trial())
