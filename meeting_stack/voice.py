"""Local voice playback and conservative, time-bounded assistant echo attribution."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import re
import subprocess
import time
import wave
from difflib import SequenceMatcher
from pathlib import Path
from typing import Literal

from fastapi import Response
from pydantic import BaseModel, ConfigDict

from .config import PolicyError


def words(text):
    return re.findall(r"[^\W_]+", text.casefold(), flags=re.UNICODE)


def playback_echo(row, playbacks):
    """Only a substantial near-complete match inside the playback time window.

    Keep the raw transcript and any mixed/unmatched speech. Echo is uncertain
    attribution and is marked disputed for evidence selection.
    """
    candidate = words(row['text'])
    if len(candidate) < 5 or row.get('source', {}).get('overlap_frames'):
        return None
    for playback in reversed(playbacks):
        end = playback.get('end_offset_ms', playback['expires_offset_ms'])
        if row['end_ms'] < playback['start_offset_ms'] - 300 or row['start_ms'] > end + 1800:
            continue
        spoken = words(playback['text'])
        size = len(candidate)
        if size > len(spoken) + 2:
            continue
        for width in range(max(1,size-2),min(len(spoken),size+2)+1):
            for start in range(len(spoken)-width+1):
                window = spoken[start:start+width]
                if candidate == window or (size >= 10 and SequenceMatcher(None,candidate,window,autojunk=False).ratio() >= .94):
                    return playback['id']
    return None


def playback_echo_sources(row, playbacks):
    single=playback_echo(row,playbacks)
    if single:
        return [single]
    if row.get('source_kind')!='system' or row.get('source',{}).get('overlap_frames'):
        return []
    # Streaming ASR can merge consecutive local replies into one long system
    # turn. Match the concatenated references only when essentially the whole
    # captured turn resembles the assistant output. Retain the raw text.
    overlapping=[p for p in playbacks if row['end_ms']>=p['start_offset_ms']-300 and
                 row['start_ms']<=p.get('end_offset_ms',p['expires_offset_ms'])+1800]
    if len(overlapping)<2:
        return []
    candidate=words(row['text'])
    expected=words(' '.join(p['text'] for p in overlapping))
    if len(candidate)<20 or len(candidate)>len(expected)+3:
        return []
    # A reply may be interrupted before its final words reach the capture.
    for width in range(max(1,len(candidate)-3),min(len(expected),len(candidate)+3)+1):
        for start in range(len(expected)-width+1):
            if SequenceMatcher(None,candidate,expected[start:start+width],autojunk=False).ratio()>=.90:
                return [p['id'] for p in overlapping]
    return []


def invocation(text, *, expect_stop=False):
    """Find the latest explicit call, including measured ASR name variants."""
    text = text.strip()
    names = r'(?<![\w-])(?:(?:hey|hello|hallo|okay|ok)\s+)?(?:turn[ -]?(?:cite|site|sight|side|zeit)|burnside)|(?<![\w-])(?:(?:hey|hello|hallo)\s+(?:assistant|assistent))'
    verbs = r'^(?:what|how|why|which|can|could|would|please|help|find|check|suggest|tell|explain|stop|wait|was|wie|warum|welche[rsn]?|kannst|könntest|bitte|hilf|finde|prüfe|erkläre|schlage|stopp|halt|warte|hör)\b'
    for match in reversed(list(re.finditer(f'(?:{names})[,:.!?\\s]+', text, flags=re.IGNORECASE))):
        request = text[match.end():].strip()[:1000]
        if not request:
            continue
        marker = match.group(0)
        boundary = match.start()==0 or bool(re.search(r'[.!?]\s*$',text[:match.start()]))
        explicit = bool(re.search(r'[:,]|^(?:hey|hello|hallo)\b',marker,re.IGNORECASE))
        interrogative = bool(re.match(verbs,request,re.IGNORECASE))
        if not (boundary or explicit or (interrogative and request.endswith('?'))):
            continue
        if not (explicit or interrogative or request.endswith('?')):
            continue
        # Burnside was a measured WLK error. Its ordinary surname use must not
        # enable a voice turn unless an explicit interrogative follows it.
        if 'burnside' in marker.casefold() and not (boundary and interrogative and request.endswith('?')):
            continue
        stop = bool(re.match(r'^(?:please\s+|bitte\s+)?(?:stop(?: speaking)?|wait|pause(?: your reply)?|stopp|halt|warte|hör auf(?: zu sprechen)?|aufhören|be quiet)(?:[.!?]([\s]|$)|$)',request,re.IGNORECASE))
        if expect_stop and re.fullmatch(r'(?:job|pop|top|stob)[.!?\s]*',request,re.IGNORECASE):
            # Measured recognition variants for the short German "stopp".
            # Only interrupt when an assistant reply is already playing.
            stop=True
        if not stop:
            parts=re.split(r'(?<=[.!?])\s+',request,maxsplit=1)
            if len(parts)>1 and len(words(parts[0]))>=4:
                request=parts[0]
            if len(words(request))<4 and not request.endswith('?'):
                continue
            if re.fullmatch(r'(?:wie können wir|how can we|what should we)[.!?\s]*',request,re.IGNORECASE):
                continue
        language = 'de' if re.search(r'\b(?:was|wie|warum|welche[rsn]?|kannst|könntest|bitte|hilf|finde|prüfe|erkläre|schlage|stopp|halt|warte|hör|wir|uns|diese|für|du|das|der|die|den)\b',request,re.IGNORECASE) else 'en'
        return request, language, stop
    return None


def partial_interrupt(store, broker, mid, capture_id, text):
    """Stop local playback promptly on an explicit buffered stop command.

    Provisional ASR is never used for factual answers or external actions.
    Interrupting playback is reversible and does not stop either capture lane.
    """
    if not isinstance(text,str) or not text.strip():
        return
    parsed=invocation(text[-1000:], expect_stop=True)
    if not parsed or not parsed[2]:
        return
    meeting=store.meeting(mid)
    offset=max(0,round((time.time()-meeting['started_at'])*1000))
    playing=[item for item in store.objects(mid,'voice_playback') if item['status']=='playing' and offset<=item['expires_offset_ms']]
    if not playing:
        return
    playback=playing[-1]
    if any(job.get('interrupt_playback_id')==playback['id'] for job in store.objects(mid,'job')):
        return
    store.put(mid,'job',{'command':'voice_interrupt','status':'completed','text':parsed[0],
                        'addressed_segment_id':'partial:'+capture_id+':'+playback['id'],
                        'addressed_end_ms':offset,'interrupt_playback_id':playback['id'],
                        'source':'provisional_asr_stop'})
    broker.publish(mid)


async def local_voice(text: str, language: str):
    script = Path(__file__).resolve().parents[1] / 'scripts' / 'local_voice.ps1'
    command = ['powershell.exe', '-NoProfile', '-NonInteractive', '-File', str(script)]
    payload = json.dumps({'text':text, 'language':language}).encode('ascii')
    try:
        result = await asyncio.to_thread(subprocess.run, command, input=payload+b'\n',
                                         capture_output=True, timeout=20, check=True,
                                         creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        audio = base64.b64decode(result.stdout.strip(), validate=True)
        with wave.open(io.BytesIO(audio), 'rb') as wav:
            length = round(1000 * wav.getnframes() / wav.getframerate())
        if not 100 <= length <= 180000 or len(audio) > 12_000_000:
            raise ValueError('voice_size')
        return audio, length
    except (OSError, ValueError, subprocess.SubprocessError, wave.Error) as exc:
        raise PolicyError('local_voice_unavailable') from exc


class PlaybackRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    review_id: str


class FinishPlayback(BaseModel):
    model_config = ConfigDict(extra='forbid')
    status: Literal['completed','cancelled','failed']


def install_voice_routes(app, store, broker, *, synthesize=local_voice):
    from .store import has_processing_consent

    def eligible(mid, review_id):
        meeting = store.meeting(mid)
        if meeting.get('closed') or meeting.get('archived') or not has_processing_consent(meeting):
            raise PolicyError('voice_processing_not_allowed')
        review = store.get(review_id,'review')
        if (review['meeting_id'] != mid or not review.get('addressed_segment_id') or not review.get('body')
                or review.get('status') in ('rejected','withdrawn')):
            raise PolicyError('voice_review_not_available')
        rows = {r['id']: r for r in store.transcript(mid)}
        if any(ident not in rows or rows[ident]['revision'] != revision or rows[ident].get('source',{}).get('disputed')
               for ident, revision in review.get('input_segment_revisions', {}).items()):
            raise PolicyError('voice_review_stale')
        return meeting, review

    @app.post('/api/meetings/{mid}/voice-playback')
    async def playback(mid: str, body: PlaybackRequest):
        meeting, review = eligible(mid, body.review_id)
        text = review['body'][:2000]
        language = review.get('reply_language','en')
        if language not in ('en','de'):
            raise PolicyError('voice_language_unavailable')
        audio, duration = await synthesize(text, language)
        eligible(mid, body.review_id)
        start = max(0, round((time.time()-meeting['started_at'])*1000))
        record = store.put(mid, 'voice_playback', {'review_id':review['id'], 'text':text,
                 'language':language, 'status':'playing', 'start_offset_ms':start,
                 'expires_offset_ms':start+duration+10000})
        broker.publish(mid)
        return Response(audio, media_type='audio/wav', headers={'X-Voice-Playback-ID':record['id'], 'Cache-Control':'no-store'})

    @app.post('/api/meetings/{mid}/voice-playback/{playback_id}/finish')
    async def finish(mid: str, playback_id: str, body: FinishPlayback):
        record = store.get(playback_id,'voice_playback')
        if record['meeting_id'] != mid:
            raise PolicyError('cross_meeting_voice_playback')
        if record['status'] != 'playing':
            return record
        end = max(record['start_offset_ms'], round((time.time()-store.meeting(mid)['started_at'])*1000))
        record = store.put(mid,'voice_playback',{**record,'status':body.status,'end_offset_ms':min(end, record['expires_offset_ms'])},playback_id)
        broker.publish(mid)
        return record
