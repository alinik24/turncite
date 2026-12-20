from __future__ import annotations
import asyncio
from pathlib import Path
import contextlib
import json
import time
from contextlib import asynccontextmanager
from typing import Literal
from urllib.parse import urlparse
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware
from websockets.asyncio.client import connect
from .config import Registry, PolicyError
from .store import Store, has_processing_consent, new_id
from .transport import ModelClient, TransportError, recent_probe
from .agent import run_job, capsule
from .behavior import behavior_profile
from .build_info import StartupBuild, ASSETS

PREPARATION_TEMPLATES={
    'class_notes':['Set a learning goal','List terms or concepts to clarify','Reserve questions for review'],
    'group_meeting':['Agree on the meeting outcome','List decisions that need an owner','Review open actions and due dates'],
    'skeptical_verifier':['Write the claim to test','Collect primary evidence','List assumptions and possible counterexamples'],
    'clarification':['Describe the audience’s starting context','List terms that need a definition','Choose what successful onboarding looks like'],
    'predictive':['Set the planning horizon','Record known constraints','Name the decision date or trigger'],
}

def default_preparation_checklist(mode: str) -> list[dict]:
    return [{'id':f'{mode}-{index+1}','text':text,'done':False}
            for index,text in enumerate(PREPARATION_TEMPLATES[mode])]

class Input(BaseModel):
    model_config=ConfigDict(extra='forbid')
class ChecklistItemInput(Input):
    id: str=Field(min_length=1,max_length=64,pattern=r'^[A-Za-z0-9_-]+$')
    text: str=Field(min_length=1,max_length=240)
    done: bool=False
    @field_validator('text')
    @classmethod
    def single_line_item(cls,value: str) -> str:
        value=value.strip()
        if not value or '\n' in value or '\r' in value:raise ValueError('Checklist item must be one non-empty line.')
        return value
class MeetingInput(Input):
    @model_validator(mode='after')
    def local_workspace_defaults(self):
        # Defaults are pre-authorized; an explicit per-meeting choice always wins.
        legacy = self.consent_confirmed if self.consent_confirmed is not None else True
        if self.capture_consent_confirmed is None:self.capture_consent_confirmed=legacy
        if self.processing_consent_confirmed is None:self.processing_consent_confirmed=legacy
        if self.auto_correct_transcript is None:self.auto_correct_transcript=False
        if self.auto_predict is None:self.auto_predict=self.processing_consent_confirmed and self.mode=='predictive'
        return self

    title: str=Field(min_length=1,max_length=200)
    series_label: str | None=Field(default=None,max_length=120)
    mode: Literal['class_notes','group_meeting','skeptical_verifier','clarification','predictive']='group_meeting'
    persona: Literal['scribe','facilitator','tutor','skeptical_reviewer','clarification_guide','strategist'] | None=None
    auto_correct_transcript: bool | None=None
    auto_predict: bool | None=None
    capture_consent_confirmed: bool | None=None
    processing_consent_confirmed: bool | None=None
    consent_confirmed: bool | None=None
    allowed_providers: list[str]=Field(default_factory=lambda:['ollama','llamacpp'],max_length=6)
    allow_billed: bool=False
    prep_checklist: list[ChecklistItemInput] | None=Field(default=None,max_length=30)
class PreparationInput(Input):
    items: list[ChecklistItemInput]=Field(max_length=30)
class BookmarkInput(Input):
    segment_revision: int=Field(gt=0)
class ParticipantInput(Input):
    name: str=Field(min_length=1,max_length=120)
    role: Literal['chair','presenter','decision_maker','expert','contributor','listener','guest']='contributor'
    attendance: Literal['invited','present','left']='present'
class MappingInput(Input):
    capture_id: str
    speaker_cluster: str=Field(min_length=1,max_length=40)
    participant_id: str
    confirmed: bool=False
class ArtifactInput(Input):
    kind: Literal['comment','note','action','decision','agenda','review','memory_candidate','series_goal']
    body: str=Field(min_length=1,max_length=10000)
    owner_participant_id: str | None=None
    due_date: str | None=None
    source_segment_ids: list[str]=Field(default_factory=list,max_length=2000)
    transcript_layer: Literal['original','refined']='original'
class ArtifactUpdateInput(Input):
    body: str=Field(min_length=1,max_length=10000)
    owner_participant_id: str | None=None
    due_date: str | None=None
class ArtifactReviewInput(Input):
    status: Literal['approved','rejected','withdrawn']
    review_note: str=Field(default='',max_length=2000)
class EvidenceInput(Input):
    source: str=Field(min_length=1,max_length=2000)
    title: str=Field(min_length=1,max_length=500)
    quote: str=Field(min_length=1,max_length=15000)
    provenance_note: str=Field(default='Manually supplied; source authenticity not independently checked.',max_length=1000)
class CommandInput(Input):
    command: Literal['brief','verify','report','review','agenda','chat','research','recall','correct','translate']
    target_language: Literal['en','de','fa','fr','es']='en'
    text: str=Field(default='',max_length=4000)
    model_key: str | None=None
    segment_ids: list[str]=Field(default_factory=list,max_length=2000)
    segment_revisions: dict[str,int]=Field(default_factory=dict,max_length=2000)
    signature: str | None=Field(default=None,max_length=500)
    automatic: bool=False
    extract_events: bool=False
    companion_reply: bool=False
    panel_review: bool=False
    reprocess: bool=False
    transcript_layer: Literal['original','refined']='original'
    memory_ids: list[str]=Field(default_factory=list,max_length=10)
    series_goal_ids: list[str]=Field(default_factory=list,max_length=10)
class CaptionInput(Input):
    text: str=Field(min_length=1,max_length=2000000)

class SnapshotInput(Input):
    capture_id: str
    lines: list[dict]=Field(max_length=20000)

class Broker:
    def __init__(self):self.clients: dict[str,set[asyncio.Queue]]={};self.on_change=None
    def publish(self,mid: str) -> None:
        for q in self.clients.get(mid,set()):
            if q.full():q.get_nowait()
            q.put_nowait('changed')
        if self.on_change:self.on_change(mid)

def create_app(registry: Registry | None = None, client: ModelClient | None = None) -> FastAPI:
    r=registry or Registry()
    store=Store(r.state/'meeting.sqlite3')
    store.enable_local_assistance()
    llm=client or ModelClient(r)
    broker=Broker()
    from .memory_graph import GraphProjector
    graph=GraphProjector(store,broker)
    queue: asyncio.Queue=asyncio.Queue(maxsize=r.runtime['max_queued_jobs'])
    active_captures: set[str]=set()
    from .native_session import NativeCapture
    native_capture=NativeCapture(store,broker,r,active_captures)

    async def worker():
        while True:
            job=await queue.get()
            try:
                store.put(job['meeting_id'],'job',{**job,'status':'running'},job['id'])
                if job.get('panel_review'):
                    from .panel import run_panel
                    artifact=await run_panel(r,store,llm,job)
                elif job['command']=='translate':
                    from .translation import run_translation
                    artifact=await run_translation(r,store,llm,job)
                else:artifact=await run_job(r,store,llm,job)
                store.put(job['meeting_id'],'job',{**job,'status':'completed','artifact_id':artifact.get('id')},job['id'])
            except (PolicyError,TransportError) as exc:
                store.put(job['meeting_id'],'job',{**job,'status':'blocked','error':str(exc)},job['id'])
                if str(exc)=='context_over_budget_use_full_context_outbox':
                    capsule(store,job['meeting_id'],job,r.state)
            except asyncio.CancelledError:
                store.put(job['meeting_id'],'job',{**job,'status':'interrupted'},job['id'])
                raise
            except Exception:
                # Avoid exporting provider response bodies or local credentials to UI/logs.
                store.put(job['meeting_id'],'job',{**job,'status':'failed','error':'internal_error'},job['id'])
            finally:
                queue.task_done();broker.publish(job['meeting_id'])

    @asynccontextmanager
    async def lifespan(app):
        # Do not repeat possibly billed work automatically after a restart.
        for job in store.objects(kind='job'):
            if job.get('status') in ('queued','running','stopping'):
                store.put(job['meeting_id'],'job',{**job,'status':'interrupted'},job['id'])
        task=asyncio.create_task(worker())
        translation_task=asyncio.create_task(translation_scheduler.run())
        yield
        translation_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):await translation_task
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):await task
        if hasattr(app.state,'shutdown_agents'):await app.state.shutdown_agents()
        if hasattr(app.state,'shutdown_visual'):await app.state.shutdown_visual()
        await native_capture.shutdown()
        await graph.shutdown()
        if client is None:await llm.close()

    app=FastAPI(title='TurnCite',version='0.1.0',lifespan=lifespan)
    app.state.store=store;app.state.registry=r
    native_capture.install(app)
    runtime_build=StartupBuild(r.root,code_root=Path(__file__).resolve().parents[1],config_dir=r.config_dir)
    app.state.build=runtime_build
    app.add_middleware(TrustedHostMiddleware,allowed_hosts=['localhost','127.0.0.1','[::1]'])

    def origin_ok(origin: str | None, host: str) -> bool:
        if not origin:return True  # Explicit local CLI requests need not send Origin.
        u=urlparse(origin)
        return u.scheme in ('http','https') and u.netloc==host

    @app.middleware('http')
    async def local_requests(request: Request, call_next):
        if not origin_ok(request.headers.get('origin'),request.headers.get('host','')):
            return JSONResponse({'error':'cross_origin_denied'},status_code=403)
        response=await call_next(request)
        response.headers['X-Content-Type-Options']='nosniff'
        response.headers['Cache-Control']='no-store'
        response.headers['X-Frame-Options']='DENY'
        response.headers['Referrer-Policy']='no-referrer'
        response.headers['Content-Security-Policy']="frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"
        return response

    @app.exception_handler(PolicyError)
    async def policy_handler(request,exc):
        return JSONResponse({'error':str(exc)},status_code=400)

    @app.get('/')
    async def index():return pinned_asset('index.html')
    @app.get('/app.js')
    async def javascript():return pinned_asset('app.js')
    @app.get('/workspace.js')
    async def workspace_javascript():return pinned_asset('workspace.js')

    from .visual import install_visual
    install_visual(app, store, r, llm, broker)

    @app.get('/companion.js')
    async def companion_javascript():return pinned_asset('companion.js')
    @app.get('/workspace.css')
    async def workspace_css():return pinned_asset('workspace.css')

    def pinned_asset(name):
        return Response(runtime_build.assets[name],media_type=ASSETS[name],headers={
            'X-MeetingStack-Build':runtime_build.metadata['source_sha256'],
            'X-MeetingStack-Asset':runtime_build.files['static/'+name]})

    @app.get('/api/build')
    async def build_manifest():return runtime_build.report(full=True)
    @app.get('/health')
    async def health():return {'ok':True,'mode':'single_user_local_starter','audio_live_tested_here':False,
                              'build':runtime_build.report(),'active_captures':len(active_captures)}
    @app.get('/api/models')
    async def models():
        return {'speech_backend':r.runtime.get('asr_backend','wlk'),'models':[{**m,'enabled':m['key'] not in r.disabled_models,'recent_chat_probe':recent_probe(r.state,m['key']), 'recent_stt_probe':m['capability']=='stt' and recent_probe(r.state,m['key'],'stt')} for m in r.models.values()],
                'vision_model':r.runtime.get('vision_model'),'routes':r.routes,'keys':r.key_status(),'unresolved':r.catalog['unresolved_identities'],
                'default_allowed_providers':list(r.runtime.get('default_allowed_providers',['ollama','llamacpp']))}
    @app.get('/api/meetings')
    async def meetings(include_archived: bool=False):
        return [m for m in store.objects(kind='meeting') if include_archived or not m.get('archived')]
    @app.post('/api/meetings')
    async def create_meeting(body: MeetingInput):
        if set(body.allowed_providers)-set(r.providers):raise PolicyError('unknown_provider')
        persona_by_mode={
            'class_notes':{'tutor','scribe'},
            'group_meeting':{'facilitator','scribe','strategist'},
            'skeptical_verifier':{'skeptical_reviewer','facilitator'},
            'clarification':{'clarification_guide','tutor'},
            'predictive':{'strategist','facilitator'},
        }
        defaults={'class_notes':'tutor','group_meeting':'facilitator',
            'skeptical_verifier':'skeptical_reviewer','clarification':'clarification_guide',
            'predictive':'strategist'}
        if body.persona and body.persona not in persona_by_mode[body.mode]:raise PolicyError('persona_not_available_for_mode')
        if (body.auto_correct_transcript or body.auto_predict) and not body.processing_consent_confirmed:
            raise PolicyError('automatic_ai_features_require_processing_consent')
        if body.auto_predict and body.mode!='predictive':raise PolicyError('automatic_prediction_requires_predictive_mode')
        if (body.auto_correct_transcript or body.auto_predict) and not body.allowed_providers:
            raise PolicyError('automatic_ai_features_require_approved_provider')
        legacy=body.consent_confirmed is True
        values=body.model_dump(exclude={'consent_confirmed','capture_consent_confirmed','processing_consent_confirmed'})
        label=(body.series_label or '').strip()
        if body.series_label is not None and not label:raise PolicyError('invalid_series_label')
        values['series_label']=label or None
        values['series_key']=label.casefold() or None
        checklist=[x.model_dump() for x in body.prep_checklist] if body.prep_checklist is not None else default_preparation_checklist(body.mode)
        if len({x['id'] for x in checklist})!=len(checklist):raise PolicyError('duplicate_preparation_checklist_ids')
        values['prep_checklist']=checklist
        values['persona']=body.persona or defaults[body.mode]
        values['capture_consent_confirmed']=(body.capture_consent_confirmed
            if body.capture_consent_confirmed is not None else legacy)
        values['processing_consent_confirmed']=(body.processing_consent_confirmed
            if body.processing_consent_confirmed is not None else legacy)
        mid=new_id()
        return store.put(mid,'meeting',{**values,'started_at':time.time(),'closed':False},mid)
    @app.get('/api/meetings/{mid}')
    async def state(mid: str):return store.state(mid)
    @app.post('/api/meetings/{mid}/close')
    async def close_meeting(mid: str):
        m=store.meeting(mid)
        if native_capture.active(mid) or any(x in active_captures for x in [c['id'] for c in store.objects(mid,'capture')]):
            raise PolicyError('stop_audio_and_wait_for_flush_before_closing')
        for item in store.objects(mid,'meeting_item'):
            if item.get('category')=='agenda' and item.get('state')=='active':
                store.put(mid,'meeting_item',{**item,'state':'paused','started_at':None,
                    'elapsed_seconds':item.get('elapsed_seconds',0)+max(0,time.time()-item['started_at']),
                    'revision':item['revision']+1},item['id'])
        result=store.put(mid,'meeting',{**m,'closed':True},mid)
        graph.schedule(mid)
        broker.publish(mid);return result
    @app.delete('/api/meetings/{mid}')
    async def delete_meeting(mid: str):
        if native_capture.active(mid) or any(x in active_captures for x in [c['id'] for c in store.objects(mid,'capture')]):
            raise PolicyError('stop_audio_before_deletion')
        if any(job.get('status') in ('queued','running') for job in store.objects(mid,'job')):
            raise PolicyError('wait_for_meeting_jobs_before_deletion')
        wal_truncated=store.delete_meeting(mid)
        return {'deleted':True,'wal_truncated':wal_truncated}
    @app.post('/api/meetings/{mid}/participants')
    async def participant(mid: str,body: ParticipantInput):
        if store.meeting(mid).get('closed'):raise PolicyError('meeting_closed')
        result=store.put(mid,'participant',body.model_dump());broker.publish(mid);return result
    @app.post('/api/meetings/{mid}/speakers')
    async def map_speaker(mid: str,body: MappingInput):
        if store.meeting(mid).get('closed'):raise PolicyError('meeting_closed')
        if not body.confirmed:raise PolicyError('speaker_assignment_requires_confirmation')
        participant=store.get(body.participant_id,'participant');capture_obj=store.get(body.capture_id,'capture')
        if participant['meeting_id']!=mid or capture_obj['meeting_id']!=mid:
            raise PolicyError('cross_meeting_identity')
        ident=mid+':speaker:'+body.capture_id+':'+body.speaker_cluster
        result=store.put(mid,'speaker_mapping',body.model_dump(),ident);broker.publish(mid);return result
    @app.post('/api/meetings/{mid}/captions')
    async def import_captions(mid: str,body: CaptionInput):
        from .captions import parse_captions
        lines,digest=await asyncio.to_thread(parse_captions,body.text)
        count=store.ingest(mid,new_id(),lines,caption_digest=digest)
        broker.publish(mid)
        return {'changed':count,'source':'captions'}

    @app.post('/api/meetings/{mid}/captures')
    async def new_capture(mid: str):return store.capture(mid)
    @app.post('/api/meetings/{mid}/transcript')
    async def ingest(mid: str,body: SnapshotInput):
        n=store.ingest(mid,body.capture_id,body.lines)
        if n>0:broker.publish(mid)
        return {'changed':n}
    @app.put('/api/meetings/{mid}/preparation')
    async def update_preparation(mid: str,body: PreparationInput):
        meeting=store.meeting(mid)
        if meeting.get('closed'):raise PolicyError('meeting_closed')
        items=[x.model_dump() for x in body.items]
        if len({x['id'] for x in items})!=len(items):raise PolicyError('duplicate_preparation_checklist_ids')
        result=store.put(mid,'meeting',{**meeting,'prep_checklist':items},mid)
        broker.publish(mid);return {'items':result['prep_checklist']}
    @app.post('/api/meetings/{mid}/bookmarks/{segment_id}')
    async def bookmark_segment(mid: str,segment_id: str,body: BookmarkInput):
        meeting=store.meeting(mid)
        if meeting.get('closed'):raise PolicyError('meeting_closed')
        line=next((x for x in store.transcript(mid) if x['id']==segment_id),None)
        if not line:raise PolicyError('bookmark_segment_not_found')
        ident=f"bookmark:{segment_id}:{body.segment_revision}"
        prior=next((x for x in store.objects(mid,'bookmark') if x['id']==ident),None)
        if body.segment_revision!=line['revision']:
            if not prior or prior.get('status')!='saved':raise PolicyError('transcript_changed_before_bookmark')
            next_status='removed'
        else:
            if not line.get('text') and (not prior or prior.get('status')!='saved'):
                raise PolicyError('bookmark_segment_not_found')
            next_status='removed' if prior and prior.get('status')=='saved' else 'saved'
        result=store.put(mid,'bookmark',{'segment_id':segment_id,'source_revision':body.segment_revision,
            'source_text':prior.get('source_text',line['text']) if prior else line['text'],
            'speaker_name':prior.get('speaker_name',line['speaker_name']) if prior else line['speaker_name'],
            'start_ms':prior.get('start_ms',line['start_ms']) if prior else line['start_ms'],
            'status':next_status,'created_at':prior.get('created_at',time.time()) if prior else time.time()},ident)
        broker.publish(mid);return result
    @app.post('/api/meetings/{mid}/artifacts')
    async def artifact(mid: str,body: ArtifactInput):
        if store.meeting(mid).get('closed'):raise PolicyError('meeting_closed')
        if body.owner_participant_id:
            if store.get(body.owner_participant_id,'participant')['meeting_id']!=mid:
                raise PolicyError('cross_meeting_owner')
        values=body.model_dump();kind=values.pop('kind');source_ids=values.pop('source_segment_ids')
        if source_ids and kind not in ('memory_candidate','series_goal'):
            transcript={x['id']:x for x in store.transcript(mid)}
            if set(source_ids)-set(transcript):raise PolicyError('unknown_transcript_segment')
            values.update(source_segment_ids=source_ids,source_segment_revisions={i:transcript[i]['revision'] for i in source_ids},source_texts={i:transcript[i]['text'] for i in source_ids})
        if kind=='comment' and not source_ids:raise PolicyError('comment_requires_source')
        if kind=='memory_candidate':
            if not store.meeting(mid).get('series_key'):raise PolicyError('memory_candidate_needs_series')
            transcript={x['id']:x for x in store.transcript(mid)}
            if not source_ids or len(set(source_ids))!=len(source_ids) or set(source_ids)-set(transcript):
                raise PolicyError('memory_candidate_needs_source_segments')
            values['source_segment_ids']=source_ids
            values['source_segment_revisions']={ident:transcript[ident]['revision'] for ident in source_ids}
            values['series_shared']=False
        elif kind=='series_goal':
            if not store.meeting(mid).get('series_key'):raise PolicyError('series_goal_needs_series')
            if source_ids:raise PolicyError('source_segments_only_for_memory_candidates')
            values['series_shared']=False
        result=store.put(mid,kind,{**values,'status':'draft' if kind in ('action','memory_candidate','series_goal') else 'owner_recorded'})
        broker.publish(mid);return result
    @app.patch('/api/meetings/{mid}/artifacts/{ident}')
    async def update_artifact(mid: str,ident: str,body: ArtifactUpdateInput):
        if store.meeting(mid).get('closed'):raise PolicyError('meeting_closed')
        current=store.get(ident)
        if current.get('meeting_id')!=mid or current.get('kind') not in ('note','action','decision','agenda','review','memory_candidate','series_goal'):
            raise PolicyError('artifact_not_found')
        if current.get('status') in ('approved','rejected'):
            raise PolicyError('reviewed_artifact_immutable')
        if body.owner_participant_id and store.get(body.owner_participant_id,'participant')['meeting_id']!=mid:
            raise PolicyError('cross_meeting_owner')
        result=store.put(mid,current['kind'],{**current,**body.model_dump(),'status':'draft','edited_at':time.time()},ident)
        broker.publish(mid);return result
    @app.post('/api/meetings/{mid}/artifacts/{ident}/review')
    async def review_artifact(mid: str,ident: str,body: ArtifactReviewInput):
        meeting=store.meeting(mid)
        current=store.get(ident)
        if current.get('meeting_id')!=mid or current.get('kind') not in ('action','memory_candidate','series_goal','report','verification','review','agenda','correction'):
            raise PolicyError('artifact_not_reviewable')
        if body.status=='withdrawn':
            if current.get('kind') not in ('memory_candidate','series_goal') or current.get('status')!='approved':
                raise PolicyError('series_context_withdrawal_not_available')
        elif meeting.get('closed'):raise PolicyError('meeting_closed')
        if current.get('status') in ('approved','rejected'):
            if body.status!='withdrawn':raise PolicyError('artifact_already_reviewed')
        if current.get('kind')=='memory_candidate' and body.status=='approved':
            if not meeting.get('series_key'):raise PolicyError('memory_candidate_needs_series')
            transcript={x['id']:x for x in store.transcript(mid)}
            ids=current.get('source_segment_ids',[]);revisions=current.get('source_segment_revisions',{})
            if not ids or any(ident not in transcript or revisions.get(ident)!=transcript[ident]['revision'] for ident in ids):
                raise PolicyError('memory_candidate_sources_changed')
        if current.get('kind')=='series_goal' and body.status=='approved' and not meeting.get('series_key'):
            raise PolicyError('series_goal_needs_series')
        if current.get('kind')=='correction' and body.status=='approved':
            source=next((x for x in store.transcript(mid) if x['id']==current.get('segment_id')),None)
            if not source or source['revision']!=current.get('source_revision'):
                raise PolicyError('transcript_changed_before_correction')
        result=store.put(mid,current['kind'],{**current,'status':body.status,'review_note':body.review_note,
            'series_shared':body.status=='approved' if current.get('kind') in ('memory_candidate','series_goal') else current.get('series_shared',False),
            'reviewed_at':time.time()},ident)
        broker.publish(mid);return result
    @app.post('/api/meetings/{mid}/evidence')
    async def evidence(mid: str,body: EvidenceInput):
        if store.meeting(mid).get('closed'):raise PolicyError('meeting_closed')
        result=store.put(mid,'evidence',{**body.model_dump(),'added_at':time.time()})
        broker.publish(mid);return result
    @app.post('/api/meetings/{mid}/commands')
    async def command(mid: str,body: CommandInput):
        meeting=store.meeting(mid)
        if body.panel_review:
            if not body.companion_reply or not r.routes.get('chat'):
                raise PolicyError('panel_requires_companion_chat')
            if any(j.get('panel_review') and j['status'] in ('queued','running') for j in store.objects(mid,'job')):
                raise PolicyError('panel_already_running')
        if body.companion_reply and (
            body.command != 'chat' or body.automatic or not 1 <= len(body.segment_ids) <= 12
            or body.transcript_layer != 'original' or body.memory_ids or body.series_goal_ids
            or (body.model_key and body.model_key != r.routes.get('chat'))
        ):
            raise PolicyError('companion_requires_manual_chat_with_selected_speech')
        if body.extract_events and (body.command!='review' or body.automatic):
            raise PolicyError('event_extraction_requires_manual_review')
        profile=behavior_profile(meeting.get('mode','group_meeting'))
        if meeting.get('closed') and body.command!='translate':raise PolicyError('meeting_closed')
        if (body.memory_ids or body.series_goal_ids) and body.command in ('correct','research','recall','translate'):
            raise PolicyError('series_context_not_supported_for_command')
        if body.automatic:
            if body.command=='correct':
                raise PolicyError('automatic_text_correction_retired')
            if body.command=='review' and not (meeting.get('mode')=='predictive' and meeting.get('auto_predict')):
                raise PolicyError('automatic_prediction_not_enabled')
            if body.command=='translate' and meeting.get('translation_target')!=body.target_language:raise PolicyError('automatic_translation_not_enabled')
            if body.command not in ('correct','review','translate'):raise PolicyError('automatic_command_not_supported')
        if body.segment_ids:
            lines={x['id']:x for x in store.transcript(mid)}
            if len(set(body.segment_ids))!=len(body.segment_ids) or set(body.segment_ids)-set(lines):
                raise PolicyError('unknown_transcript_segment')
            if body.segment_revisions and any(body.segment_revisions.get(i)!=lines[i]['revision'] for i in body.segment_ids):
                raise PolicyError('transcript_changed_before_correction' if body.command=='correct' else 'selected_transcript_changed')
            body=body.model_copy(update={'segment_revisions':{i:lines[i]['revision'] for i in body.segment_ids}})
            if body.companion_reply and (
                any(not lines[i]['text'].strip() for i in body.segment_ids)
                or sum(len(lines[i]['text']) for i in body.segment_ids) > 6000
            ):
                raise PolicyError('companion_speech_selection_outside_budget')
        if body.command=='recall':return {'matches':store.search(body.text,mid),'scope':'this_meeting_only'}
        if body.command=='verify' and not store.objects(mid,'evidence'):
            result=store.put(mid,'verification',{'body':'No independent evidence is attached. Transcript text shows what was said, not whether it is true. Add a source in Notes, or use Research to find source leads.',
                'claim':body.text,'status':'draft','verdict':'insufficient_evidence','evidence_ids':[],
                'input_segment_ids':body.segment_ids,'input_segment_revisions':body.segment_revisions,'transcript_layer':body.transcript_layer})
            broker.publish(mid);return result
        if not has_processing_consent(meeting):raise PolicyError('processing_consent_required')
        if body.command=='translate':
            if not body.segment_ids or len(body.segment_ids)>8:raise PolicyError('translation_requires_1_to_8_segments')
            if body.automatic:
                attempted={(i,v) for j in store.objects(mid,'job') if j.get('command')=='translate'
                           and j.get('target_language')==body.target_language
                           for i,v in j.get('segment_revisions',{}).items()}
                fresh=[i for i in body.segment_ids if (i,body.segment_revisions[i]) not in attempted]
                if not fresh:return {'status':'already_translated','message':'These revisions already have a translation attempt.'}
                body=body.model_copy(update={'segment_ids':fresh,'segment_revisions':{i:body.segment_revisions[i] for i in fresh}})
            if sum(len(x['text']) for x in store.transcript(mid) if x['id'] in body.segment_ids)>5000:
                raise PolicyError('translation_batch_too_large')
            if any(j.get('command')=='translate' and j.get('status') in ('queued','running') for j in store.objects(mid,'job')):
                raise PolicyError('translation_in_progress')
        if body.command=='correct':
            transcript={x['id']:x for x in store.transcript(mid) if x.get('text')}
            if body.segment_ids:
                if len(set(body.segment_ids))!=len(body.segment_ids) or set(body.segment_ids)-set(transcript):
                    raise PolicyError('unknown_transcript_segment')
                if body.segment_revisions and any(body.segment_revisions.get(ident)!=transcript[ident]['revision'] for ident in body.segment_ids):
                    raise PolicyError('transcript_changed_before_correction')
            existing={(x.get('segment_id'),x.get('source_revision')) for x in store.objects(mid,'correction')
                      if not body.reprocess or x.get('status') in ('approved','rejected')}
            attempted={(ident,rev) for job in store.objects(mid,'job') if job.get('command')=='correct'
                       and job.get('status') in ('queued','running','completed')
                       and (not body.automatic or job.get('automatic')) and (not body.reprocess or job.get('reprocess'))
                       for ident,rev in job.get('segment_revisions',{}).items()}
            requested=body.segment_ids or [x['id'] for x in store.transcript(mid)[-20:] if x.get('text')]
            fresh=[ident for ident in requested if (ident,transcript[ident]['revision']) not in existing
                   and (ident,transcript[ident]['revision']) not in attempted]
            if not fresh:return {'status':'completed','corrections':[],'message':'No new transcript revisions need correction.'}
            body=body.model_copy(update={'segment_ids':fresh,
                'segment_revisions':{ident:transcript[ident]['revision'] for ident in fresh}})
        if body.automatic and body.command=='review':
            if not body.signature:raise PolicyError('automatic_prediction_signature_required')
            if any(x.get('command')=='review' and x.get('automatic') and x.get('signature')==body.signature
                   for x in store.objects(mid,'job')):
                return {'status':'already_reviewed','signature':body.signature}
            transcript={x['id']:x for x in store.transcript(mid) if x.get('text')}
            if not body.segment_ids or len(set(body.segment_ids))!=len(body.segment_ids) or set(body.segment_ids)-set(transcript):
                raise PolicyError('automatic_prediction_needs_stable_segments')
            if body.segment_revisions and any(body.segment_revisions.get(ident)!=transcript[ident]['revision'] for ident in body.segment_ids):
                raise PolicyError('transcript_changed_before_automatic_analysis')
            body=body.model_copy(update={'segment_revisions':{ident:transcript[ident]['revision'] for ident in body.segment_ids}})
        if body.automatic and body.command!='translate':
            used=sum(1 for x in store.objects(mid,'job') if x.get('automatic') and x.get('command')==body.command)
            limit=profile.correction_budget if body.command=='correct' else profile.prediction_budget
            if used>=limit:raise PolicyError('automatic_'+('correction' if body.command=='correct' else 'prediction')+'_budget_reached')
        key=body.model_key or r.routes.get(body.command)
        if not key and body.command!='research':raise PolicyError('model_route_not_configured')
        if key:
            r.authorize(key,'chat',allowed_providers=meeting['allowed_providers'],allow_billed=meeting['allow_billed'],meeting_use=True,meeting_task=body.command)
        if body.memory_ids:store.select_series_memories(mid,body.memory_ids)
        if body.series_goal_ids:store.select_series_goals(mid,body.series_goal_ids)
        if body.command!='research' and queue.full():raise PolicyError('job_queue_full')
        snapshot={}
        if body.extract_events and not body.segment_ids:
            rows=[x for x in store.transcript(mid) if x.get('text')]
            if not rows or len(rows)>2000:raise PolicyError('event_extraction_requires_current_speech')
            body=body.model_copy(update={'segment_ids':[x['id'] for x in rows],
                'segment_revisions':{x['id']:x['revision'] for x in rows}})
        if body.segment_ids and body.command not in ('correct','research'):
            snapshot={'transcript_snapshot':[dict(x) for x in store.transcript(mid) if x['id'] in body.segment_ids]}
        if body.extract_events:
            from .event_drafts import selected_sources
            snapshot['event_source_snapshot']=selected_sources(store,mid,{**body.model_dump(),**snapshot})
        job=store.put(mid,'job',{**body.model_dump(),**snapshot,'behavior_profile':profile.model_dump(),'model_key':key,'status':'awaiting_owner' if body.command=='research' else 'queued'})
        if body.command=='research':
            path=capsule(store,mid,job,r.state)
            job=store.put(mid,'job',{**job,'capsule':str(path.relative_to(r.state))},job['id'])
        else:queue.put_nowait(job)
        broker.publish(mid);return job
    from .live_translation import TranslationScheduler
    async def enqueue_translation(mid,rows,target):
        return await command(mid,CommandInput(command='translate',target_language=target,
            segment_ids=[x['id'] for x in rows],segment_revisions={x['id']:x['revision'] for x in rows},automatic=True))
    translation_scheduler=TranslationScheduler(store,enqueue_translation,broker.publish)
    broker.on_change=translation_scheduler.notify
    app.state.translation_scheduler=translation_scheduler
    @app.get('/api/meetings/{mid}/export')
    async def export(mid: str):
        return PlainTextResponse(store.export(mid),headers={'Content-Disposition':f'attachment; filename="meeting-{mid}.md"'})
    @app.get('/api/meetings/{mid}/series-memory/export')
    async def export_series_memory(mid: str):
        record=store.meeting(mid)
        if not record.get('series_key'):raise PolicyError('meeting_has_no_series')
        return PlainTextResponse(store.export_series_memory(mid),headers={'Content-Disposition':f'attachment; filename="series-context-{mid}.md"'})

    @app.websocket('/events/{mid}')
    async def events(ws: WebSocket,mid: str):
        if not origin_ok(ws.headers.get('origin'),ws.headers.get('host','')):
            await ws.close(code=1008);return
        try:store.meeting(mid)
        except PolicyError:await ws.close(code=1008);return
        await ws.accept();q=asyncio.Queue(maxsize=4);broker.clients.setdefault(mid,set()).add(q)
        try:
            await ws.send_json({'event':'connected'})
            while True:
                # Heartbeats are transport-only: no model calls, no supervisor polling.
                try:await asyncio.wait_for(q.get(),timeout=25)
                except asyncio.TimeoutError:pass
                await ws.send_json({'event':'changed'})
        except (WebSocketDisconnect,RuntimeError):pass
        finally:broker.clients.get(mid,set()).discard(q)

    @app.websocket('/asr/{mid}')
    async def audio(ws: WebSocket,mid: str,source: str='microphone'):
        if not origin_ok(ws.headers.get('origin'),ws.headers.get('host','')):
            await ws.close(code=1008);return
        # One upstream ASR session per source lane: microphone and shared/system audio are never mixed.
        try:cap=store.capture(mid,source_kind=source)
        except PolicyError:await ws.close(code=1008);return
        await ws.accept();active_captures.add(cap['id'])
        tasks=[];completed=False;end_reason="client_disconnected"
        try:
            backend=r.runtime.get('asr_backend','wlk')
            if backend=='local_turns':
                from .live_turns import decode
                await decode(ws,r.runtime['speaker_runtime'],store,mid,cap,broker)
                completed=True
                return
            if backend=='nemo':
                from .speech.runtime import open_native
                connection=open_native(r.runtime['nemo_ws'],cap={'native_v3':r.runtime.get('native_v3',False),'capture_id':cap['id'],'source_kind':cap.get('source_kind','microphone')})
            elif backend=='wlk':
                connection=connect(r.runtime['asr_ws']+'?mode=full',max_size=32*1024*1024,open_timeout=10,ping_timeout=60)
            else:raise PolicyError('unsupported_speech_backend')
            async with connection as upstream:
                await ws.send_json({'type':'capture','capture_id':cap['id'],'source_kind':cap['source_kind']})
                async def send_audio():
                    while True:
                        event=await ws.receive()
                        if event['type']=='websocket.disconnect':return
                        if event.get('bytes') is not None:
                            if len(event['bytes'])>2*1024*1024:raise PolicyError('audio_frame_too_large')
                            await upstream.send(event['bytes'])
                async def read_transcript():
                    nonlocal completed
                    async for message in upstream:
                        if not isinstance(message,str):continue
                        data=json.loads(message)
                        if 'lines' in data:
                            changed=store.ingest(mid,cap['id'],data['lines'])
                            if changed>0:broker.publish(mid)
                        from .voice import partial_interrupt
                        partial_interrupt(store,broker,mid,cap['id'],data.get('buffer_transcription'))
                        await ws.send_text(message)
                        if data.get('status')=='error' or data.get('error'):
                            raise PolicyError('upstream_asr_failed')
                        if data.get('type')=='ready_to_stop':completed=True;return
                tasks=[asyncio.create_task(send_audio()),asyncio.create_task(read_transcript())]
                done,pending=await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    if task.exception():raise task.exception()
        except WebSocketDisconnect:pass
        except Exception as exc:
            end_reason=str(exc) if isinstance(exc,PolicyError) else type(exc).__name__
            with contextlib.suppress(Exception):await ws.send_json({'type':'error','error':'Speech connection failed; previous transcript is saved. Restart recording after checking the local speech service.'})
        finally:
            for task in tasks:
                task.cancel()
            if tasks:await asyncio.gather(*tasks,return_exceptions=True)
            store.put(mid,'capture',{**cap,'completed':completed,'end_reason':'flushed' if completed else end_reason},cap['id'])
            active_captures.discard(cap['id']);broker.publish(mid)
            with contextlib.suppress(Exception):await ws.close()
    from .meeting_state import install_meeting_state
    install_meeting_state(app,store,broker)
    from .agent_access import install_agent_access
    install_agent_access(app,r,store,broker)
    from .workspace import install_workspace_routes
    from .history import install_history_routes
    install_history_routes(app,store,broker,active_captures)
    install_workspace_routes(app,r,store,broker,llm,active_captures,MeetingInput)
    from .research import install_research_routes
    research_notify=install_research_routes(app,store,broker,graph=graph,registry=r,model_client=llm)
    from .voice import install_voice_routes
    install_voice_routes(app,store,broker)
    def notify_context(mid):
        translation_scheduler.notify(mid)
        research_notify(mid)
    broker.on_change=notify_context
    from .refinement import install_refinement_routes
    install_refinement_routes(app,r,store,broker,llm)
    from .followup import install_followup
    install_followup(app,store,broker)
    return app
