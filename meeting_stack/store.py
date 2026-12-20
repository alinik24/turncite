from __future__ import annotations
import json
import math
import re
import shutil
import sqlite3
import time
import uuid
from pathlib import Path
from .config import PolicyError

def new_id() -> str:
    return uuid.uuid4().hex

def has_capture_consent(meeting: dict) -> bool:
    if 'capture_consent_confirmed' in meeting:
        return meeting['capture_consent_confirmed'] is True
    return meeting.get('consent_confirmed') is True

def has_processing_consent(meeting: dict) -> bool:
    if 'processing_consent_confirmed' in meeting:
        return meeting['processing_consent_confirmed'] is True
    return meeting.get('consent_confirmed') is True

def timestamp_ms(value: str) -> int:
    try:
        parts = [float(x) for x in value.split(':')]
        if len(parts) != 3 or not all(math.isfinite(x) for x in parts) or min(parts) < 0 or parts[1] >= 60 or parts[2] >= 60:
            raise ValueError()
        return round((parts[0]*3600 + parts[1]*60 + parts[2])*1000)
    except (ValueError, AttributeError):
        raise PolicyError('invalid_asr_timestamp') from None

class _ScopedConnection(sqlite3.Connection):
    # sqlite3's normal context manager only commits or rolls back. Close the
    # file handle deterministically, including when a transaction fails.
    def __exit__(self, *exc):
        try:
            return super().__exit__(*exc)
        finally:
            self.close()


class Store:
    """Single-host SQLite authority. Agent memories are not the meeting record."""
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True,exist_ok=True)
        self.path = path
        with self.connect() as c:
            c.executescript('''
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS objects(
              id TEXT PRIMARY KEY, meeting TEXT NOT NULL, kind TEXT NOT NULL,
              data TEXT NOT NULL, created REAL NOT NULL);
            CREATE INDEX IF NOT EXISTS objects_scope ON objects(meeting,kind);
            CREATE TABLE IF NOT EXISTS segments(
              id TEXT PRIMARY KEY, meeting TEXT NOT NULL, capture TEXT NOT NULL,
              idx INTEGER NOT NULL, data TEXT NOT NULL, revision INTEGER NOT NULL,
              UNIQUE(meeting,capture,idx));
            CREATE TABLE IF NOT EXISTS audit(
              seq INTEGER PRIMARY KEY AUTOINCREMENT, meeting TEXT, action TEXT,
              data TEXT NOT NULL, created REAL NOT NULL);
            CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(id UNINDEXED,meeting UNINDEXED,text);
            ''')
            if sqlite3.sqlite_version_info >= (3,42,0):
                c.execute("INSERT INTO transcript_fts(transcript_fts,rank) VALUES('secure-delete',1)")

    def enable_local_assistance(self):
        """Fill missing legacy fields, preserving explicit choices across restarts."""
        for meeting in self.objects(kind='meeting'):
            if meeting.get('closed'):continue
            consent=meeting.get('consent_confirmed',True)
            processing=meeting.get('processing_consent_confirmed',consent)
            defaults={'capture_consent_confirmed':consent,'processing_consent_confirmed':processing,
                      'auto_correct_transcript':False,'auto_predict':processing and meeting.get('mode')=='predictive',
                      'allowed_providers':['ollama','llamacpp']}
            missing={k:v for k,v in defaults.items() if k not in meeting}
            if missing:self.put(meeting['id'],'meeting',{**meeting,**missing},meeting['id'])

    def connect(self) -> sqlite3.Connection:
        c=sqlite3.connect(self.path, timeout=10, factory=_ScopedConnection)
        c.row_factory=sqlite3.Row
        c.execute('PRAGMA busy_timeout=10000')
        c.execute('PRAGMA secure_delete=ON')
        return c

    def put(self, meeting: str, kind: str, data: dict, ident: str | None = None) -> dict:
        ident=ident or new_id()
        obj={**data,'id':ident,'meeting_id':meeting,'kind':kind}
        with self.connect() as c:
            if kind=='meeting' and obj.get('folder_id'):
                # Serialize assignment with delete_folder's reference check. A
                # preceding route-level get() is not sufficient across writers.
                c.execute('BEGIN IMMEDIATE')
                folder=c.execute(
                    "SELECT id FROM objects WHERE id=? AND meeting='_local' AND kind='meeting_folder'",
                    (obj['folder_id'],),
                ).fetchone()
                if folder is None:raise PolicyError('object_not_found')
            old=c.execute('SELECT data FROM objects WHERE id=?',(ident,)).fetchone()
            if old and json.loads(old['data']).get('meeting_id') != meeting:
                raise PolicyError('cross_meeting_object')
            c.execute('INSERT INTO objects VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
                      (ident,meeting,kind,json.dumps(obj),time.time()))
            c.execute('INSERT INTO audit(meeting,action,data,created) VALUES(?,?,?,?)',
                      (meeting,'update:'+kind if old else 'create:'+kind,
                       json.dumps({'id':ident,'before':json.loads(old['data']) if old else None,'after':obj}),time.time()))
        return obj

    def get(self, ident: str, kind: str | None = None) -> dict:
        with self.connect() as c:
            row=c.execute('SELECT kind,data FROM objects WHERE id=?',(ident,)).fetchone()
        if not row or (kind and row['kind'] != kind):
            raise PolicyError('object_not_found')
        return json.loads(row['data'])

    def objects(self, meeting: str | None = None, kind: str | None = None) -> list[dict]:
        terms,values=[],[]
        if meeting is not None:terms.append('meeting=?');values.append(meeting)
        if kind:terms.append('kind=?');values.append(kind)
        sql='SELECT data FROM objects'+(' WHERE '+' AND '.join(terms) if terms else '')+' ORDER BY created'
        with self.connect() as c:rows=c.execute(sql,values).fetchall()
        return [json.loads(x['data']) for x in rows]

    def audit(self, meeting: str) -> list[dict]:
        self.meeting(meeting)
        with self.connect() as c:
            rows=c.execute('SELECT seq,action,data,created FROM audit WHERE meeting=? ORDER BY seq',(meeting,)).fetchall()
        return [{'seq':x['seq'],'action':x['action'],'data':json.loads(x['data']),'created':x['created']} for x in rows]

    def delete_meeting(self, meeting: str) -> bool:
        record=self.meeting(meeting)
        if not record.get('closed'):
            raise PolicyError('close_meeting_before_deletion')
        jobs=self.objects(meeting,'job')
        outbox=(self.path.parent/'outbox')
        if outbox.is_symlink():
            raise PolicyError('unsafe_outbox_path')
        outbox_root=outbox.resolve()
        targets=[]
        for job in jobs:
            ident=job.get('id','')
            if not ident or Path(ident).name!=ident or ident in ('.','..'):
                raise PolicyError('unsafe_outbox_path')
            target=outbox/ident
            if target.is_symlink() or (target.exists() and getattr(target.lstat(),'st_file_attributes',0)&0x400):
                raise PolicyError('unsafe_outbox_path')
            if target.resolve().parent!=outbox_root:
                raise PolicyError('unsafe_outbox_path')
            if target.exists():
                if not target.is_dir():raise PolicyError('unsafe_outbox_path')
                targets.append(target)
        for target in targets:
            shutil.rmtree(target)
        c=self.connect()
        try:
            with c:
                c.execute('DELETE FROM transcript_fts WHERE meeting=?',(meeting,))
                c.execute("INSERT INTO transcript_fts(transcript_fts) VALUES('optimize')")
                c.execute('DELETE FROM segments WHERE meeting=?',(meeting,))
                c.execute('DELETE FROM audit WHERE meeting=?',(meeting,))
                c.execute('DELETE FROM objects WHERE meeting=?',(meeting,))
        finally:
            c.close()
        c=self.connect()
        try:
            checkpoint=c.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
        except sqlite3.OperationalError:
            return False
        finally:
            c.close()
        return not checkpoint or checkpoint[0]==0

    def delete_folder(self, folder_id: str) -> None:
        """Delete only a real, empty folder, without changing meeting records."""
        with self.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            row = c.execute(
                "SELECT data FROM objects WHERE id=? AND meeting='_local' AND kind='meeting_folder'",
                (folder_id,),
            ).fetchone()
            if row is None:
                raise PolicyError('object_not_found')
            # The folder relationship lives inside the canonical meeting record.
            # Include archived meetings so no reference is silently orphaned.
            records = c.execute("SELECT data FROM objects WHERE kind='meeting'").fetchall()
            if any(json.loads(x['data']).get('folder_id') == folder_id for x in records):
                raise PolicyError('folder_not_empty_move_meetings_first')
            c.execute(
                "DELETE FROM objects WHERE id=? AND meeting='_local' AND kind='meeting_folder'",
                (folder_id,),
            )
            c.execute('INSERT INTO audit(meeting,action,data,created) VALUES(?,?,?,?)',
                      ('_local', 'delete:meeting_folder',
                       json.dumps({'id':folder_id,'before':json.loads(row['data']),'after':None}), time.time()))

    def meeting(self, ident: str) -> dict:
        return self.get(ident,'meeting')

    SOURCE_KINDS=('microphone','system')

    def capture(self, meeting: str, source_kind: str = 'microphone') -> dict:
        m=self.meeting(meeting)
        if not has_capture_consent(m):raise PolicyError('recording_consent_required')
        if m.get('closed'):raise PolicyError('meeting_closed')
        if source_kind not in self.SOURCE_KINDS:raise PolicyError('invalid_source_kind')
        return self.put(meeting,'capture',{'offset_ms':max(0,round((time.time()-m['started_at'])*1000)),
                                           'completed':False,'source_kind':source_kind})

    def ingest(self, meeting: str, capture: str, lines: list[dict], *, caption_digest=None, replay_digest=None,
               append_at: int | None = None) -> int:
        if append_at is not None and (caption_digest or replay_digest or type(append_at) is not int or append_at < 0):
            raise PolicyError('invalid_append')
        m=self.meeting(meeting)
        if not has_capture_consent(m):raise PolicyError('recording_consent_required')
        if replay_digest and (caption_digest or not has_processing_consent(m)):
            raise PolicyError('invalid_replay_import')
        if caption_digest or replay_digest:
            if m.get('archived'):raise PolicyError('meeting_in_trash')
            cap=dict(id=capture,kind='capture',meeting_id=meeting,source_kind='captions',
                     offset_ms=0,completed=True,caption_sha256=caption_digest)
            if replay_digest:
                cap.pop('caption_sha256')
                cap.update(source_kind='replay', replay_sha256=replay_digest)
        else:
            cap=self.get(capture,'capture')
            if cap.get('source_kind')=='replay':raise PolicyError('replay_track_is_immutable')
            if cap.get('source_kind')=='captions':raise PolicyError('caption_track_is_immutable')
        if m.get('closed'):raise PolicyError('meeting_closed')
        if cap['meeting_id'] != meeting:raise PolicyError('cross_meeting_capture')
        normalized=[]
        for i,line in enumerate(lines, start=append_at or 0):
            if not isinstance(line,dict) or 'start' not in line or 'end' not in line:
                raise PolicyError('invalid_asr_segment')
            # Preserve silent segments in canonical data; do not feed them to reasoning.
            text=line.get('text') or ''
            if not isinstance(text,str) or len(text)>50000:raise PolicyError('invalid_asr_text')
            start,end=timestamp_ms(line['start']),timestamp_ms(line['end'])
            if end<start:raise PolicyError('invalid_asr_interval')
            normalized.append((i,{'capture_id':capture,'source_index':i,'speaker_cluster':str(line.get('speaker','unknown')),
                'source_kind':cap.get('source_kind','microphone'),
                'text':text,'start_ms':cap['offset_ms']+start,'end_ms':cap['offset_ms']+end,'source':line}))
        changed=0
        with self.connect() as c:
            if append_at is not None:
                c.execute('BEGIN IMMEDIATE')
            if caption_digest or replay_digest:
                c.execute('BEGIN IMMEDIATE')
                if c.execute("SELECT 1 FROM objects WHERE meeting=? AND kind='capture'",(meeting,)).fetchone():
                    raise PolicyError('replay_requires_empty_meeting' if replay_digest else 'captions_require_empty_meeting')
                c.execute('INSERT INTO objects VALUES(?,?,?,?,?)',(capture,meeting,'capture',json.dumps(cap),time.time()))
                c.execute('INSERT INTO audit(meeting,action,data,created) VALUES(?,?,?,?)',
                          (meeting,'create:capture',json.dumps(dict(id=capture,before=None,after=cap)),time.time()))
            count=c.execute('SELECT COUNT(*) FROM segments WHERE capture=?',(capture,)).fetchone()[0]
            if append_at is not None:
                if count != append_at:
                    raise PolicyError('capture_cursor_changed')
            elif len(normalized)<count:raise PolicyError('asr_snapshot_shrank_preserved_previous_data')
            for i,data in normalized:
                ident=capture+':'+str(i)
                encoded=json.dumps(data,sort_keys=True)
                old=c.execute('SELECT data,revision FROM segments WHERE id=?',(ident,)).fetchone()
                if old and old['data']==encoded:continue
                revision=old['revision']+1 if old else 1
                c.execute('INSERT INTO segments VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,revision=excluded.revision',
                          (ident,meeting,capture,i,encoded,revision))
                c.execute('DELETE FROM transcript_fts WHERE id=?',(ident,))
                c.execute('INSERT INTO transcript_fts VALUES(?,?,?)',(ident,meeting,data['text']))
                c.execute('INSERT INTO audit(meeting,action,data,created) VALUES(?,?,?,?)',
                    (meeting,'transcript_revision',json.dumps({'id':ident,'revision':revision,
                     'before':json.loads(old['data']) if old else None,'after':data}),time.time()))
                changed+=1
        return changed

    def transcript(self, meeting: str, include_removed: bool=False) -> list[dict]:
        self.meeting(meeting)
        from .voice import playback_echo_sources
        playbacks = self.objects(meeting,'voice_playback')
        mappings={(x['capture_id'],x['speaker_cluster']):x['participant_id']
                  for x in self.objects(meeting,'speaker_mapping')}
        participants={x['id']:x for x in self.objects(meeting,'participant')}
        with self.connect() as c:rows=c.execute('SELECT * FROM segments WHERE meeting=?',(meeting,)).fetchall()
        removed={x['segment_id'] for x in self.objects(meeting,'transcript_removal') if x.get('removed') and x.get('layer','original')=='original'}
        overrides={x['segment_id']:x['participant_id'] for x in self.objects(meeting,'segment_speaker')}
        result=[]
        for row in rows:
            if row['id'] in removed and not include_removed:continue
            data=json.loads(row['data'])
            pid=overrides.get(row['id']) or mappings.get((data['capture_id'],data['speaker_cluster']))
            result.append({'id':row['id'],'revision':row['revision'],**data,'participant_id':pid,
                           'speaker_name':participants.get(pid,{}).get('name',
                               ('Caption · '+data['speaker_cluster']) if data.get('source_kind')=='captions'
                               else ('Overlapping voices' if data.get('source',{}).get('overlap_frames') else 'Unknown '+data['speaker_cluster']))})
        if playbacks:
            for row in result:
                echoes = playback_echo_sources(row, playbacks)
                if echoes:
                    row['source'] = {**row['source'], 'disputed':True, 'assistant_playback_id':echoes[0], 'assistant_playback_ids':echoes}
                    row['speaker_name'] = 'Possible TurnCite playback'
        return sorted(result,key=lambda x:(x['start_ms'],x['capture_id'],x['source_index']))

    def search(self, query: str, meeting: str) -> list[dict]:
        self.meeting(meeting)
        words=query.split()[:12]
        if not words:return []
        folded=[word.casefold() for word in words]
        manual=[]
        searchable={'note','action','decision','agenda','review','report','verification','evidence','memory_candidate','series_goal','bookmark','visual_observation'}
        for item in self.objects(meeting):
            if item['kind'] not in searchable:continue
            text=' '.join(str(item[key]) for key in ('body','title','quote','source','source_text')
                          if isinstance(item.get(key),str))
            if text and all(word in text.casefold() for word in folded):
                manual.append({'id':item['id'],'meeting':meeting,'text':text,'kind':item['kind'],
                               'status':item.get('status')})
        phrase=' AND '.join('"'+w.replace('"','""')+'"' for w in words)
        with self.connect() as c:
            rows=c.execute('SELECT id,meeting,text FROM transcript_fts WHERE transcript_fts MATCH ? AND meeting=? LIMIT 20',
                           (phrase,meeting)).fetchall()
        visible={x['id'] for x in self.transcript(meeting)}
        return (manual+[dict(x) for x in rows if x['id'] in visible])[:20]

    def series_memories(self, meeting: str) -> list[dict]:
        """Return only owner-approved, explicitly shared memories with current source revisions."""
        current=self.meeting(meeting)
        series=current.get('series_key')
        if not series:return []
        results=[]
        for item in self.objects(kind='memory_candidate'):
            if item.get('status')!='approved' or item.get('series_shared') is not True:continue
            try:origin=self.meeting(item['meeting_id'])
            except PolicyError:continue
            if origin.get('series_key')!=series:continue
            source_ids=item.get('source_segment_ids',[])
            revisions=item.get('source_segment_revisions',{})
            lines={x['id']:x for x in self.transcript(origin['id'])}
            if not source_ids or any(ident not in lines or revisions.get(ident)!=lines[ident]['revision'] for ident in source_ids):
                continue
            results.append({**item,'source_meeting_title':origin['title']})
        return results

    def select_series_memories(self, meeting: str, ids: list[str]) -> list[dict]:
        if not ids:return []
        if len(ids)>10 or len(set(ids))!=len(ids):raise PolicyError('invalid_series_memory_selection')
        available={item['id']:item for item in self.series_memories(meeting)}
        if set(ids)-set(available):raise PolicyError('series_memory_not_available')
        return [{key:item[key] for key in ('id','body','source_segment_ids','source_segment_revisions','source_meeting_title')}
                for item in (available[ident] for ident in ids)]

    def series_goals(self, meeting: str) -> list[dict]:
        """Return owner-approved goals explicitly shared with the same recurring series."""
        current=self.meeting(meeting)
        series=current.get('series_key')
        if not series:return []
        results=[]
        for item in self.objects(kind='series_goal'):
            if item.get('status')!='approved' or item.get('series_shared') is not True:continue
            try:origin=self.meeting(item['meeting_id'])
            except PolicyError:continue
            if origin.get('series_key')!=series:continue
            results.append({**item,'source_meeting_title':origin['title'],
                'source_series_label':origin.get('series_label')})
        return results

    def select_series_goals(self, meeting: str, ids: list[str]) -> list[dict]:
        if not ids:return []
        if len(ids)>10 or len(set(ids))!=len(ids):raise PolicyError('invalid_series_goal_selection')
        available={item['id']:item for item in self.series_goals(meeting)}
        if set(ids)-set(available):raise PolicyError('series_goal_not_available')
        return [{key:item.get(key) for key in ('id','body','source_meeting_title','source_series_label')}
                for item in (available[ident] for ident in ids)]

    def state(self, meeting: str) -> dict:
        from .behavior import behavior_profile
        return {'meeting':self.meeting(meeting),'transcript':self.transcript(meeting),
                'behavior_profile':behavior_profile(self.meeting(meeting).get('mode','group_meeting')).model_dump(),
                'objects':[x for x in self.objects(meeting) if x['kind']!='meeting'],
                'series_memories':self.series_memories(meeting),'series_goals':self.series_goals(meeting)}

    def export(self, meeting: str) -> str:
        s=self.state(meeting)
        lines=['# '+s['meeting']['title'],'','Local meeting record. AI outputs remain drafts until reviewed.','',
               '## Permissions',
               f"- Capture/transcription permission confirmed: {'yes' if has_capture_consent(s['meeting']) else 'no'}",
               f"- AI-processing permission confirmed: {'yes' if has_processing_consent(s['meeting']) else 'no'}",
               '- Permitted providers: '+', '.join(s['meeting'].get('allowed_providers',[])),
               '', '## Participants']
        for p in (x for x in s['objects'] if x['kind']=='participant'):
            lines.append(f"- {p['name']} | role: {p['role']} | attendance: {p['attendance']}")
        lines.extend(['','## Transcript'])
        for t in s['transcript']:
            text=json.dumps(t['text'],ensure_ascii=False) if t['text'] else '[no transcript text]'
            speaker=json.dumps(t['speaker_name'],ensure_ascii=False)
            lines.append(f"[{t['start_ms']/1000:.1f}s] {speaker}: {text} [source={t['id']}; revision={t['revision']}]")
            record=dict(t)
            payload=json.dumps(record,ensure_ascii=False,indent=2)
            fence='`'*max([3]+[len(run)+1 for run in re.findall(r'`+',payload)])
            lines.extend(['','Transcript record payload:',fence+'json',payload,fence])
        checklist=s['meeting'].get('prep_checklist',[])
        if checklist:
            lines.extend(['','## Preparation checklist'])
            for item in checklist:lines.append(f"- [{'x' if item.get('done') else ' '}] {item['text']}")
        for kind in ['comment','translation','note','action','decision','agenda','review','report','verification','evidence','memory_candidate','series_goal','workspace_file','bookmark','correction','meeting_item','agent_proposal']:
            items=[x for x in s['objects'] if x['kind']==kind]
            if kind=='bookmark':items=[x for x in items if x.get('status')=='saved']
            if items:
                title={'correction':'Transcript correction suggestions','bookmark':'Transcript bookmarks'}.get(kind,kind.replace('_',' ').title())
                lines.extend(['','## '+title])
                for x in items:lines.extend(['',json.dumps(x,ensure_ascii=False,indent=2)])
        used={ident for x in s['objects'] for ident in x.get('memory_ids',[])}
        if used:
            shared={x['id']:x for x in s.get('series_memories',[])}
            lines.extend(['','## Approved recurring context used'])
            for ident in sorted(used):
                item=shared.get(ident)
                if item:
                    lines.extend(['',json.dumps({key:item[key] for key in ('id','body','source_meeting_title',
                        'source_segment_ids','source_segment_revisions')},ensure_ascii=False,indent=2)])
                else:
                    # Retain the link even if later revisions or a withdrawal made the memory ineligible.
                    lines.extend(['',json.dumps({'id':ident,'status':'no longer available in current series',
                        'provenance':next((x.get('memory_sources',{}).get(ident) for x in s['objects']
                            if ident in x.get('memory_ids',[])),None)},ensure_ascii=False,indent=2)])
        used_goals={ident for x in s['objects'] for ident in x.get('series_goal_ids',[])}
        if used_goals:
            shared={x['id']:x for x in s.get('series_goals',[])}
            lines.extend(['','## Approved recurring goals used'])
            for ident in sorted(used_goals):
                item=shared.get(ident)
                if item:
                    lines.extend(['',json.dumps({key:item[key] for key in ('id','body','source_meeting_title',
                        'source_series_label')},ensure_ascii=False,indent=2)])
                else:
                    lines.extend(['',json.dumps({'id':ident,'status':'no longer available in current series',
                        'provenance':next((x.get('series_goal_sources',{}).get(ident) for x in s['objects']
                            if ident in x.get('series_goal_ids',[])),None)},ensure_ascii=False,indent=2)])
        return '\n'.join(lines)+'\n'

    def export_series_memory(self, meeting: str) -> str:
        record=self.meeting(meeting)
        memories=self.series_memories(meeting);goals=self.series_goals(meeting)
        lines=['# Approved recurring context · '+(record.get('series_label') or 'no series'),'',
            'Owner-approved local context capsule. Memory entries remain linked to exact transcript revisions; goals are owner-authored and explicitly shared.',
            'No audio or full transcript is included. This file is a manual export; it does not update Hermes or another service.']
        if not memories and not goals:lines.extend(['','No current approved memories or goals are available for this series.'])
        if goals:
            lines.extend(['','## Goals'])
            for item in goals:
                payload=json.dumps({key:item[key] for key in ('id','body','source_meeting_title',
                    'source_series_label','review_note','reviewed_at') if key in item},ensure_ascii=False,indent=2)
                fence='`'*max([3]+[len(run)+1 for run in re.findall(r'`+',payload)])
                lines.extend(['','### '+item['source_meeting_title'],'',fence+'json',payload,fence])
        for item in memories:
            payload=json.dumps({key:item[key] for key in ('id','body','source_meeting_title','series_label',
                'source_segment_ids','source_segment_revisions','review_note','reviewed_at') if key in item},
                ensure_ascii=False,indent=2)
            fence='`'*max([3]+[len(run)+1 for run in re.findall(r'`+',payload)])
            lines.extend(['','## '+item['source_meeting_title'],'',fence+'json',payload,fence])
        return '\n'.join(lines)+'\n'
