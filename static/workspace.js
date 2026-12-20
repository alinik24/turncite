'use strict';
// Workspace presentation reuses the capture and canonical-record adapter in app.js.
let localProfile={name:'My workspace',allowed_providers:['ollama'],default_mode:'group_meeting',processing_permitted:false,auto_correct:true};
let meetingHistory=[],followLive=true,followRefined=true,editingSegment=null,editingSpeaker=null,documentId='',documentRevision=0,documentDirty=false,refreshInFlight=null;
let meterContext=null,meterFrame=0,meterLevel=0;const audioMeters=new Map();
let translationBusy=false,translationSettingsBusy=false,translationNextAt=0;
const speakerPalette=[['#4563ac','#f0f4ff'],['#2e806f','#edf8f4'],['#8a5dad','#f7f0fc'],['#a66b35','#fcf4e9'],['#a75273','#fcf0f5'],['#408197','#edf7fa']];
const uiDate=(seconds,options={dateStyle:'medium',timeStyle:'short'})=>new Intl.DateTimeFormat(undefined,options).format(new Date(seconds*1000));
function notice(id,text,error=false){$(id).textContent=text;$(id).classList.toggle('error',error);}
function openDrawer(id){
  if(id==='profileDrawer'){refreshBuildStatus();syncProviderChecks(state?.meeting.allowed_providers||['ollama','llamacpp']);renderConnections();renderAssignments();}
  if(id==='shareDrawer')renderShareChoices();
  if(id==='agentsDrawer')renderAgentSetup();
  $(id).showModal();updateControls();
}
for(const button of document.querySelectorAll('[data-drawer]'))button.onclick=()=>openDrawer(button.dataset.drawer);
for(const button of document.querySelectorAll('[data-close]'))button.onclick=()=>button.closest('dialog').close();
for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('close',()=>{if(mid)syncProviderChecks(state?.meeting.allowed_providers||[]);else syncProviderChecks(['ollama','llamacpp']);updateControls();});
function toolTab(id){for(const b of document.querySelectorAll('[data-panel]')){const active=b.dataset.panel===id;b.setAttribute('aria-selected',String(active));b.tabIndex=active?0:-1;$(b.dataset.panel).hidden=!active;}}
for(const button of document.querySelectorAll('[data-panel]')){button.onclick=()=>toolTab(button.dataset.panel);button.onkeydown=e=>{const tabs=[...document.querySelectorAll('[data-panel]')],index=tabs.indexOf(button);if(['ArrowRight','ArrowLeft','Home','End'].includes(e.key)){e.preventDefault();const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(index+(e.key==='ArrowRight'?1:tabs.length-1))%tabs.length;toolTab(tabs[next].dataset.panel);tabs[next].focus();}};}
function speakerTheme(line){const people=(state?.objects||[]).filter(x=>x.kind==='participant');const personIndex=people.findIndex(x=>x.id===line.participant_id);const clusters=[...new Set((state?.transcript||[]).map(x=>x.capture_id+':'+x.speaker_cluster))];const index=personIndex>=0?personIndex:people.length+Math.max(0,clusters.indexOf(line.capture_id+':'+line.speaker_cluster));return speakerPalette[index%speakerPalette.length];}
function enhanceTranscript(){
  const lines=state?.transcript||[];$('transcriptEmpty').hidden=Boolean(lines.some(x=>x.text));
  const clean=false;
  for(const line of lines){const row=$('transcript').querySelector('[data-segment="'+CSS.escape(line.id)+'"]');if(!row)continue;const [color,tint]=speakerTheme(line);row.style.setProperty('--speaker-color',color);row.style.setProperty('--speaker-tint',tint);row.dataset.initials=(line.participant_id?line.speaker_name.split(/\s+/).map(x=>x[0]).slice(0,2).join(''):'?').toUpperCase();
    const speaker=row.querySelector('.speaker');speaker.setAttribute('role','button');speaker.tabIndex=0;speaker.setAttribute('aria-label','Name speaker '+line.speaker_name);speaker.onclick=()=>{if(state.meeting.closed)return;editingSpeaker=line;$('speakerName').value=line.participant_id?line.speaker_name:'';$('speakerSaveStatus').textContent='';$('speakerDialog').showModal();};speaker.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();speaker.click();}};
    const timestamp=row.querySelector('.timestamp');timestamp.textContent=new Date((state.meeting.started_at*1000)+line.start_ms).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});timestamp.dateTime=new Date((state.meeting.started_at*1000)+line.start_ms).toISOString();timestamp.title='Meeting offset '+(line.start_ms/1000).toFixed(1)+'s · recognition revision '+line.revision;
    const corrections=state.objects.filter(x=>x.kind==='correction'&&x.segment_id===line.id&&x.source_revision===line.revision&&['draft','approved'].includes(x.status));
    const selected=corrections.filter(x=>x.source==='owner_correction').at(-1)||corrections.filter(x=>x.status==='approved').at(-1)||corrections.at(-1);
    row.querySelector('.transcriptText').textContent=clean&&selected?selected.corrected_text:line.text;
    row.querySelectorAll('.workspace-action,.source-disclosure').forEach(x=>x.remove());
    const actions=row.querySelector('.line-actions');const source=document.createElement('span');source.className='source-label workspace-action';source.textContent=line.participant_id?'Identity confirmed':'Unassigned speaker';actions.append(source);
    const edit=document.createElement('button');edit.type='button';edit.className='workspace-action';edit.textContent='Edit wording';edit.disabled=Boolean(state.meeting.closed);edit.onclick=()=>{editingSegment=line;$('correctionText').value=selected?.corrected_text||line.text;$('correctionDialog').showModal();};actions.append(edit);
    if(selected&&clean){const badge=document.createElement('span');badge.className='correction-label workspace-action';badge.textContent=selected.source==='owner_correction'?'Edited by you':selected.status==='approved'?'Correction accepted':'AI correction · draft';actions.append(badge);const disclosure=document.createElement('details');disclosure.className='source-disclosure';const summary=document.createElement('summary');summary.textContent='Original wording & provenance';const text=document.createElement('p');text.textContent=line.text+'\nSource revision '+line.revision+(selected.model_key?' · '+selected.model_key:' · Local owner');disclosure.append(summary,text);row.append(disclosure);}
  }
  renderRefined();
  if(followLive)$('transcript').scrollTop=$('transcript').scrollHeight;
}
const baseUpdateControls=updateControls;
updateControls=function(){baseUpdateControls();const open=Boolean(state)&&!state.meeting.closed;const settings=$('profileDrawer').open;const profile=$('profileDrawer').open;
  for(const id of ['mode','persona'])$(id).disabled=Boolean(state)&&(!open||(!settings&&id!=='title'));

  $('title').disabled=false;
  document.querySelectorAll('.providerChoice').forEach(x=>x.disabled=!profile);
  const seriesLocked=Boolean(state?.objects.some(x=>['memory_candidate','series_goal'].includes(x.kind)));
  $('seriesName').disabled=Boolean(state)&&(!open||seriesLocked);$('seriesName').title=seriesLocked?'Series is fixed because this meeting contains recurring memories or goals.':'';

  $('saveMeetingSettings').hidden=false;$('saveMeetingSettings').disabled=Boolean(state)&&!open;$('saveMeetingSettings').textContent=state?'Save meeting settings':'Create meeting';
  $('create').hidden=Boolean(state);$('quickStart').textContent=state?'Record':'Start a meeting';$('quickStart').disabled=Boolean(state?.meeting.closed)||activeAudio();
  $('newMeeting').disabled=activeAudio();$('saveDocument').disabled=!open;$('prepareAgent').disabled=!open;$('runHermes').disabled=!open||!state?.meeting.processing_consent_confirmed;
  if(state){$('meetingDate').textContent=uiDate(state.meeting.started_at)+' · '+(state.meeting.closed?'Completed':'Meeting workspace');}
  $('downloadShare').disabled=!state;
};
const baseRefresh=refresh;
refresh=async function(){
  if(refreshInFlight){await refreshInFlight;if(!mid||state?.meeting.id===mid)return;}
  refreshInFlight=(async()=>{const oldId=state?.meeting.id;const selectedTask=$('command').value;const oldScroll=$('transcript').scrollTop;
    const editing=$('profileDrawer').open;const settingsDraft=editing?['mode','persona','seriesName','meetingAssistance'].map(id=>[id,$(id).value,$(id).checked]):null;
    const providers=$('profileDrawer').open?[...document.querySelectorAll('.providerChoice')].filter(x=>x.checked).map(x=>x.value):null;
    await baseRefresh();if(!state)return;
    if(oldId===state.meeting.id){$('command').value=selectedTask;fillModelPicker();}
    if(document.activeElement!==$('title'))$('title').value=state.meeting.title;
    if(settingsDraft&&oldId===state.meeting.id){updateModeUi(settingsDraft[0][1],settingsDraft[1][1]);for(const [id,value,checked] of settingsDraft){$(id).value=value;$(id).checked=checked;}}
    if(!editing)$('meetingAssistance').checked=consentGranted(state.meeting,'processing_consent_confirmed');
    if(providers)syncProviderChecks(providers);
    enhanceTranscript();renderAgentActivity();if(!followLive)$('transcript').scrollTop=oldScroll;renderDocuments();renderHistory();$('seriesGoals').classList.toggle('has-context',Boolean(state.meeting.series_key));updateControls();
  })();try{await refreshInFlight;}finally{refreshInFlight=null;}
};
const baseListMeetings=listMeetings;
let meetingFolders=[];let folderEditingId="";const collapsedFolders=new Set();
listMeetings=async function(){await baseListMeetings();[meetingHistory,meetingFolders]=await Promise.all([api('/api/meetings?include_archived=true'),api('/api/folders')]);renderFolderPicker();renderHistory();};
function renderFolderPicker(){const picker=$('historyFolder'),value=picker.value;picker.replaceChildren(new Option('All meetings',''),new Option('Unfiled','unfiled'));for(const folder of meetingFolders)picker.add(new Option(folder.name,folder.id));picker.add(new Option('Trash','trash'));picker.value=value;if(picker.selectedIndex<0)picker.value='';$('manageFolderMeetings').hidden=!(picker.value==='unfiled'||meetingFolders.some(x=>x.id===picker.value));}
function renderHistory(){
  const root=$('meetingList'),query=$('meetingSearch').value.toLowerCase(),folder=$('historyFolder').value;
  root.replaceChildren();
  const groups=new Map();
  if(!folder){for(const group of [{id:'',name:'Unfiled'},...meetingFolders]){
    const section=document.createElement('details');section.className='history-folder';section.open=!collapsedFolders.has(group.id);section.ontoggle=()=>{if(section.open)collapsedFolders.delete(group.id);else collapsedFolders.add(group.id);};
    const heading=document.createElement('summary');heading.append(document.createTextNode(group.name));
    if(group.id){const options=document.createElement('button');options.type='button';options.textContent='⋯';options.setAttribute('aria-label','Folder options for '+group.name);options.onclick=e=>{e.preventDefault();e.stopPropagation();folderEditingId=group.id;$('folderName').value=group.name;$('folderDelete').hidden=false;$('folderError').textContent='';$('folderEditor').showModal();};heading.append(options);}
    else{const manage=document.createElement('button');manage.type='button';manage.textContent='⋯';manage.title='Manage Unfiled meetings';manage.setAttribute('aria-label','Manage Unfiled meetings');manage.onclick=e=>{e.preventDefault();e.stopPropagation();openHistoryBatch('');};heading.append(manage);}
    const children=document.createElement('div');children.className='folder-meetings';section.append(heading,children);root.append(section);groups.set(group.id,children);
  }}
  for(const meeting of [...meetingHistory].reverse().filter(x=>x.title.toLowerCase().includes(query)&&Boolean(x.archived)===(folder==='trash')&&(!folder||folder==='trash'||(folder==='unfiled'?!x.folder_id:x.folder_id===folder)))){
    const row=document.createElement('div');row.className='history-row';
    const b=document.createElement('button');b.type='button';b.className='history-open';b.textContent=meeting.title;b.setAttribute('aria-current',String(meeting.id===mid));
    const meta=document.createElement('span');meta.textContent=uiDate(meeting.started_at,{month:'short',day:'numeric'})+' · '+(meetingFolders.find(x=>x.id===meeting.folder_id)?.name||MODE[meeting.mode]?.label||'Meeting');b.append(meta);
    b.onclick=async()=>{try{if(documentDirty&&!confirm('Discard the unsaved document before changing meetings?'))return;await selectMeeting(meeting.id);if(mid!==meeting.id)return;resetDocument();renderHistory();}catch(e){status(e.message,true);}};
    const menu=document.createElement('button');menu.type='button';menu.className='history-menu';menu.textContent='⋯';menu.setAttribute('aria-label','Options for '+meeting.title);menu.onclick=()=>openHistoryEditor(meeting);
    row.append(b,menu);(groups.get(meeting.folder_id||'')||root).append(row);
  }
  if(!root.children.length){const p=document.createElement('p');p.className='empty';p.textContent=folder==='trash'?'Trash is empty.':'No meetings here yet.';root.append(p);}
}
$('historyFolder').onchange=()=>{renderFolderPicker();renderHistory();};
$('manageFolderMeetings').onclick=()=>openHistoryBatch($('historyFolder').value==='unfiled'?'':$('historyFolder').value);
$('newFolder').onclick=()=>{folderEditingId='';const dialog=$('folderEditor');$('folderName').value='';$('folderDelete').hidden=true;$('folderError').textContent='';dialog.showModal();$('folderName').focus();};
$('folderForm').onsubmit=async e=>{e.preventDefault();try{const folder=await api('/api/folders'+(folderEditingId?'/'+folderEditingId:''),{name:$('folderName').value},folderEditingId?'PATCH':'POST');await listMeetings();$('historyFolder').value='';collapsedFolders.delete(folder.id);renderHistory();$('folderEditor').close();}catch(error){$('folderError').textContent=error.message;}};
// Unfiled is a virtual grouping (folder_id=''), never a deletable folder.
let historyBatchFolderId='',historyBatchBusy=false;
function unarchivedFolderMeetings(folderId){return meetingHistory.filter(m=>!m.archived&&(m.folder_id||'')===folderId);}
function renderHistoryBatch(){
  const root=$('historyBatchItems');root.replaceChildren();
  const members=unarchivedFolderMeetings(historyBatchFolderId);
  for(const m of members){const label=document.createElement('label');label.className='check';const input=document.createElement('input');input.type='checkbox';input.value=m.id;input.className='history-batch-choice';const text=document.createElement('span');text.textContent=m.title+(m.closed?' (closed)':'');label.append(input,text);root.append(label);}
  if(!members.length){const empty=document.createElement('p');empty.textContent='No meetings to manage.';root.append(empty);}
  $('historyBatchMove').disabled=!members.length;$('historyBatchTrash').disabled=!members.length;
}
function openHistoryBatch(folderId){
  if(historyBatchBusy){status('Meeting update in progress.');return;}
  if(folderId && !meetingFolders.some(f=>f.id===folderId))throw new Error('Unknown folder');
  historyBatchFolderId=folderId;
  $('historyBatchTitle').textContent='Manage '+(meetingFolders.find(f=>f.id===folderId)?.name||'Unfiled');
  $('historyBatchHint').textContent=folderId?'Select individual meetings. To remove this folder, move all meetings out first.':'Unfiled is a view of meetings without a folder. You can move or trash the meetings, but not delete this view.';
  const target=$('historyBatchDestination');target.replaceChildren(new Option('Unfiled',''));
  for(const f of meetingFolders)target.add(new Option(f.name,f.id));
  target.value=folderId?'':(meetingFolders[0]?.id||'');
  $('historyBatchError').textContent='';renderHistoryBatch();$('historyBatchEditor').showModal();
}
function selectedHistoryBatchIds(){return [...document.querySelectorAll('#historyBatchItems .history-batch-choice:checked')].map(x=>x.value);}
$('historyBatchSelectAll').onclick=()=>{document.querySelectorAll('#historyBatchItems .history-batch-choice').forEach(x=>x.checked=true);};
$('historyBatchSelectNone').onclick=()=>{document.querySelectorAll('#historyBatchItems .history-batch-choice').forEach(x=>x.checked=false);};
async function executeHistoryBatch(action){
  if(historyBatchBusy)return;
  const ids=selectedHistoryBatchIds(),destination=$('historyBatchDestination').value;
  if(!ids.length){$('historyBatchError').textContent='Select at least one meeting.';return;}
  if(action==='move'&&destination===historyBatchFolderId){$('historyBatchError').textContent='Choose a different destination folder.';return;}
  if(action==='trash'){
    if(activeAudio()||documentDirty){$('historyBatchError').textContent='Stop recording and save your document before moving meetings to Trash.';return;}
    if(!confirm('Move '+ids.length+' selected meeting(s) to Trash? Open meetings will be completed. You can restore them later.'))return;
  }
  historyBatchBusy=true;$('historyBatchMove').disabled=true;$('historyBatchTrash').disabled=true;
  let completed=0;const failures=[];
  try{
    // Preflight every destructive operation before modifying any meeting.
    const records=new Map();
    if(action==='trash'){
      for(const id of ids){const record=await api('/api/meetings/'+id);
        if(record.meeting.archived||record.objects.some(x=>x.kind==='job'&&['queued','running'].includes(x.status)))throw new Error('One of the selected meetings has running tasks or is already in Trash. No meetings were moved.');
        records.set(id,record.meeting);
      }
    }
    for(const id of ids){try{
      if(action==='move')await api('/api/meetings/'+id+'/history',{folder_id:destination},'PATCH');
      else{
        if(!records.get(id).closed)await api('/api/meetings/'+id+'/close',{});
        await api('/api/meetings/'+id+'/history',{archived:true},'PATCH');
        if(mid===id){clearMeetingDrafts();await selectMeeting('');resetDocument();renderRefined();renderAgentActivity();}
      }
      completed++;
    }catch(error){failures.push(id.slice(0,8)+': '+error.message);}}
    await listMeetings();renderHistoryBatch();
    if(failures.length)$('historyBatchError').textContent=completed+' of '+ids.length+' updated. Failures: '+failures.join('; ');
    else{$('historyBatchEditor').close();status(completed+' meeting(s) '+(action==='move'?'moved.':'moved to Trash.'));}
  }catch(error){$('historyBatchError').textContent=error.message;}
  finally{historyBatchBusy=false;const remaining=unarchivedFolderMeetings(historyBatchFolderId).length;$('historyBatchMove').disabled=!remaining;$('historyBatchTrash').disabled=!remaining;}
}
$('historyBatchMove').onclick=()=>executeHistoryBatch('move');
$('historyBatchTrash').onclick=()=>executeHistoryBatch('trash');
$('folderDelete').onclick=async()=>{const button=$('folderDelete');if(button.disabled)return;button.disabled=true;try{
  if(!folderEditingId)throw new Error('Unfiled is not a deletable folder.');
  if(!confirm('Delete this empty folder? Its meetings must be moved out first.'))return;
  await api('/api/folders/'+folderEditingId,undefined,'DELETE');
  if($('historyFolder').value===folderEditingId)$('historyFolder').value='';
  await listMeetings();$('folderEditor').close();status('Empty folder deleted.');
}catch(error){$('folderError').textContent=error.message;}finally{button.disabled=false;}};
let historyEditingId='';
function openHistoryEditor(meeting){historyEditingId=meeting.id;$('historyTitle').value=meeting.title;const picker=$('historyMove');picker.replaceChildren(new Option('Unfiled',''));for(const folder of meetingFolders)picker.add(new Option(folder.name,folder.id));picker.value=meeting.folder_id||'';$('historyRemove').textContent=meeting.archived?'Restore meeting':'Move to trash';$('historyDelete').hidden=!meeting.archived;$('historyRemove').dataset.restore=String(Boolean(meeting.archived));$('historyRemove').dataset.icon=meeting.archived?'refresh-cw':'trash';$('historyError').textContent='';$('historyEditor').showModal();}
$('historyForm').onsubmit=async e=>{e.preventDefault();try{await api('/api/meetings/'+historyEditingId+'/history',{title:$('historyTitle').value,folder_id:$('historyMove').value},'PATCH');if(mid===historyEditingId)await refresh();await listMeetings();$('historyEditor').close();}catch(error){$('historyError').textContent=error.message;}};
$('historyRemove').onclick=async()=>{try{
  const id=historyEditingId,restore=$('historyRemove').dataset.restore==='true';
  if(!restore){if(activeAudio())throw new Error('Stop recording and wait for final words before removing a meeting.');if(documentDirty)throw new Error('Save your document before removing a meeting.');if(!confirm('Move this meeting to Trash? An open meeting will be completed. You can restore its record later.'))return;const current=await api('/api/meetings/'+id);if(current.objects.some(x=>x.kind==='job'&&['queued','running'].includes(x.status)))throw new Error('Wait for this meeting’s tasks to finish before moving it to Trash.');if(!current.meeting.closed)await api('/api/meetings/'+id+'/close',{});}
  await api('/api/meetings/'+id+'/history',{archived:!restore},'PATCH');
  if(!restore&&mid===id){clearMeetingDrafts();await selectMeeting('');resetDocument();renderRefined();renderAgentActivity();}
  await listMeetings();$('historyEditor').close();
}catch(error){$('historyError').textContent=error.message;}};
$('historyDelete').onclick=async()=>{const button=$('historyDelete');if(button.disabled)return;button.disabled=true;try{
  const id=historyEditingId,meeting=meetingHistory.find(m=>m.id===id);
  if(!meeting?.archived)throw new Error('Move this meeting to Trash before permanent deletion.');
  if(activeAudio()||documentDirty)throw new Error('Stop recording and save your document first.');
  if(!confirm('Permanently delete this meeting, transcript, notes and associated local records? This cannot be undone.'))return;
  const result=await api('/api/meetings/'+id,undefined,'DELETE');
  if(mid===id){clearMeetingDrafts();await selectMeeting('');resetDocument();renderRefined();renderAgentActivity();}
  await listMeetings();$('historyEditor').close();
  status(result.wal_truncated?'Meeting permanently deleted.':'Meeting deleted; WAL checkpoint was blocked by another reader.');
}catch(error){$('historyError').textContent=error.message;}finally{button.disabled=false;}};
$('meetingSearch').oninput=renderHistory;
function applyProfile(){$('meetingAssistance').checked=true;syncProviderChecks(['ollama','llamacpp']);updateModeUi(localProfile.default_mode,defaultPersona(localProfile.default_mode),true);prepMode=localProfile.default_mode;prepItems=checklistTemplate(prepMode);renderPreparationChecklist();fillModelPicker();}
$('newMeeting').onclick=async()=>{try{if(documentDirty&&!confirm('Discard the unsaved document before creating another meeting?'))return;await selectMeeting('');if(mid)return;clearMeetingDrafts();$('title').value='';applyProfile();resetDocument();renderRefined();renderAgentActivity();$('transcriptEmpty').hidden=false;renderHistory();$('title').focus();}catch(e){status(e.message,true);}};
const createClick=$('create').onclick;
$('create').onclick=async()=>{if(!$('title').value.trim())$('title').value='Meeting · '+new Date().toLocaleDateString(undefined,{month:'short',day:'numeric'});const folder=$('historyFolder').value;await createClick();if(mid){try{if(meetingFolders.some(x=>x.id===folder)){await api('/api/meetings/'+mid+'/history',{folder_id:folder},'PATCH');await refresh();await listMeetings();}}catch(e){status('Meeting created, but folder could not be saved: '+e.message,true);}$('profileDrawer').close();renderHistory();}};
$('quickStart').onclick=async()=>{if(!mid)await $('create').onclick();if(!mid)return;await $('record').onclick();};
$('saveMeetingSettings').onclick=async()=>{if(!mid){await $('create').onclick();return;}try{await api('/api/meetings/'+mid+'/settings',{title:$('title').value.trim()||state.meeting.title,series_label:$('seriesName').value.trim()||null,mode:$('mode').value,persona:$('persona').value,processing_consent_confirmed:$('meetingAssistance').checked,auto_correct_transcript:false,auto_predict:$('meetingAssistance').checked&&$('mode').value==='predictive',allowed_providers:selectedProviders()},'PATCH');$('profileDrawer').close();await refresh();await listMeetings();status('Settings saved.');}catch(e){status(e.message,true);}};
let titleSaveTimer=null,titleSaveChain=Promise.resolve();
function saveMeetingTitle(id=mid,title=$('title').value.trim()){if(!id||!title)return;titleSaveChain=titleSaveChain.then(async()=>{try{const saved=await api('/api/meetings/'+id+'/history',{title},'PATCH');if(mid===id&&state)state.meeting.title=saved.title;await listMeetings();}catch(e){status(e.message,true);}});return titleSaveChain;}
$('title').oninput=()=>{clearTimeout(titleSaveTimer);const id=mid,title=$('title').value.trim();titleSaveTimer=setTimeout(()=>saveMeetingTitle(id,title),500);};
$('title').onchange=()=>{clearTimeout(titleSaveTimer);saveMeetingTitle();};
$('title').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('title').blur();}};
$('followTranscript').onclick=()=>{followLive=!followLive;$('followTranscript').setAttribute('aria-pressed',String(followLive));$('followTranscript').textContent=followLive?'Follow live':'Reading history';if(followLive)$('transcript').scrollTop=$('transcript').scrollHeight;};
$('transcript').addEventListener('wheel',e=>{if(e.deltaY<0&&followLive){followLive=false;$('followTranscript').setAttribute('aria-pressed','false');$('followTranscript').textContent='Reading history';}},{passive:true});

$('speakerForm').onsubmit=async e=>{e.preventDefault();$('saveSpeaker').disabled=true;try{await api('/api/meetings/'+mid+'/segments/'+editingSpeaker.id+'/name',{name:$('speakerName').value.trim()},'PUT');$('speakerDialog').close();await refresh();}catch(e){notice('speakerSaveStatus',e.message,true);}finally{$('saveSpeaker').disabled=false;}};
$('saveCorrection').onclick=async()=>{try{await api('/api/meetings/'+mid+'/segments/'+encodeURIComponent(editingSegment.id)+'/correction',{source_revision:editingSegment.revision,text:$('correctionText').value});$('correctionDialog').close();await refresh();}catch(e){status(e.message,true);}};
function renderConnections(){const root=$('connectionStatus');root.replaceChildren();for(const [provider,keyState] of Object.entries(modelData.keys)){const div=document.createElement('div');div.className='connection-row';div.textContent=provider+' · '+(keyState==='present'?'Credential configured':keyState==='not_required'?'Local service':'Credential missing');const sub=document.createElement('small');const ready=modelData.models.filter(x=>x.provider===provider&&x.recent_chat_probe&&meetingQualified(x,'brief'));sub.textContent=ready.length?ready.map(x=>x.model).join(', ')+' · recently checked':'Run a model check to confirm availability';div.append(sub);root.append(div);}}
$('refreshDevices').onclick=async()=>{try{const devices=await navigator.mediaDevices.enumerateDevices();$('deviceList').replaceChildren();for(const d of devices.filter(x=>['audioinput','audiooutput'].includes(x.kind))){const li=document.createElement('li');li.textContent=(d.kind==='audioinput'?'Microphone: ':'Speaker: ')+(d.label||'System default · browser permission needed for name');$('deviceList').append(li);}if(!$('deviceList').children.length){const li=document.createElement('li');li.textContent='Device details are available after browser permission.';$('deviceList').append(li);}}catch(e){status('Could not enumerate audio devices: '+e.message,true);}};
function renderDocuments(){const root=$('documentList');root.replaceChildren();for(const doc of (state?.objects||[]).filter(x=>x.kind==='workspace_file')){const b=document.createElement('button');b.className='document-card';b.textContent=doc.title;const info=document.createElement('small');info.textContent=doc.sharing+' · revision '+doc.revision;b.append(info);b.onclick=()=>{if(documentDirty&&!confirm('Discard unsaved document changes?'))return;documentId=doc.document_id;documentRevision=doc.revision;$('docTitle').value=doc.title;$('docBody').value=doc.body;$('docSharing').value=doc.sharing;documentDirty=false;};root.append(b);}}
for(const id of ['docTitle','docBody','docSharing'])$(id).addEventListener('input',()=>documentDirty=true);
$('saveDocument').onclick=async()=>{try{needMeeting();const doc=await api('/api/meetings/'+mid+'/documents/'+(documentId||crypto.randomUUID()),{title:$('docTitle').value.trim(),body:$('docBody').value,sharing:$('docSharing').value,revision:documentRevision},'PUT');documentId=doc.document_id;documentRevision=doc.revision;documentDirty=false;notice('docStatus','Saved revision '+doc.revision+' · '+doc.sharing);await refresh();}catch(e){notice('docStatus',e.message,true);}};
$('newDocument').onclick=()=>{if(documentDirty&&!confirm('Discard unsaved document changes?'))return;documentId='';documentRevision=0;$('docTitle').value='';$('docBody').value='';$('docSharing').value='private';documentDirty=false;};
$('importDocument').onchange=async()=>{try{const file=$('importDocument').files[0];if(!file)return;if(documentDirty&&!confirm('Discard unsaved document changes?'))return;if(file.size>100000)throw new Error('Choose a text document under 100 KB.');documentId='';documentRevision=0;$('docTitle').value=file.name;$('docBody').value=await file.text();$('docSharing').value='private';documentDirty=true;notice('docStatus','Imported locally. Save to add this document to the meeting.');}catch(e){notice('docStatus',e.message,true);}};
function renderShareChoices(){const root=$('shareDocuments');root.replaceChildren();for(const doc of (state?.objects||[]).filter(x=>x.kind==='workspace_file'&&x.sharing==='team')){const label=document.createElement('label');label.className='check';const input=document.createElement('input');input.type='checkbox';input.value=doc.id;const span=document.createElement('span');span.textContent=doc.title;label.append(input,span);root.append(label);}}
$('downloadShare').onclick=async()=>{try{needMeeting();const response=await fetch('/api/meetings/'+mid+'/share-package',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({document_ids:[...$('shareDocuments').querySelectorAll('input:checked')].map(x=>x.value),include_transcript:$('shareTranscript').checked,include_records:$('shareRecords').checked})});if(!response.ok)throw new Error((await response.json()).error);const url=URL.createObjectURL(await response.blob());const a=document.createElement('a');a.href=url;a.download='meeting-shared.zip';a.click();setTimeout(()=>URL.revokeObjectURL(url),1500);notice('shareStatus','Selected content downloaded. Share this file with your chosen recipients.');}catch(e){notice('shareStatus',e.message,true);}};
$('prepareAgent').onclick=async()=>{try{needMeeting();const job=await api('/api/meetings/'+mid+'/commands',{command:'research',text:$('ask').value||'Review this meeting and propose improvements, questions, and next steps with source provenance.'});notice('agentStatus','Agent workspace prepared: '+job.capsule+'. No agent has run yet.');await refresh();}catch(e){notice('agentStatus',e.message,true);}};
window.addEventListener('beforeunload',e=>{if(documentDirty||activeAudio()){e.preventDefault();e.returnValue='';}});
(async()=>{$('profileBadge').textContent=localProfile.name;if(!mid)applyProfile();await listMeetings();const connections=await api('/api/connections');for(const agent of connections.agents){const span=document.createElement('span');span.className='agent-chip';span.textContent=agent.id+' · '+(agent.installed?'installed':'not detected');$('agentConnections').append(span);}updateControls();})().catch(e=>status(e.message,true));

let activeHermesJob='';
function renderAgentActivity(){
 const jobs=(state?.objects||[]).filter(x=>x.kind==='job'&&x.command==='background_research');const last=jobs.filter(x=>['queued','running'].includes(x.status)).at(-1)||jobs.at(-1);activeHermesJob=last&&['queued','running'].includes(last.status)?last.id:'';$('cancelHermes').disabled=!activeHermesJob;
 if(last)notice('agentStatus','Research · '+last.status+(last.error?' · '+friendlyError(last.error):''),last.status==='blocked');
 const root=$('copilotResults');root.replaceChildren();for(const item of (state?.objects||[]).filter(x=>['review','report','verification','agenda'].includes(x.kind)&&x.body&&!/^HTTP \d{3}:/.test(x.body)).slice(-8).reverse()){
  const card=document.createElement('article');card.className='artifact';const title=document.createElement('h3');title.textContent=(item.addressed_segment_id?'TurnCite reply':item.source==='background_research'?'Research sources':item.source==='hermes'?'Historical Hermes':'Copilot')+' · '+(item.status||'draft');const p=document.createElement('p');p.textContent=item.body;card.append(title,p);if(item.addressed_segment_id)card.append(participantVoiceButton(item));if(item.research_sources?.length){const evidence=document.createElement('details');const heading=document.createElement('summary');heading.textContent='Evidence used';evidence.append(heading);for(const source of item.research_sources){const row=document.createElement('p');const stale=source.segment_id&&!(state?.transcript||[]).some(line=>line.id===source.segment_id&&line.revision===source.revision);row.textContent=(stale?'Superseded · ':'')+(source.id?'['+source.id+'] ':'')+(source.title||source.kind)+(source.text?' · '+source.text:'');evidence.append(row);}card.append(evidence);}for(const claim of item.claim_candidates||[]){const current=(state?.transcript||[]).find(line=>line.id===claim.segment_id&&line.revision===claim.revision);if(!current)continue;const quote=document.createElement('blockquote');quote.textContent=claim.quote;const button=document.createElement('button');button.type='button';button.textContent='Review claim search';button.onclick=()=>{$('ask').value='Assess this meeting claim: '+claim.quote;$('agentWeb').checked=true;$('agentWeb').onchange();$('agentPublicQuery').value=claim.public_query;$('agentPublicQuery').focus();};card.append(quote,button);}if(item.public_web){const meta=document.createElement('small');meta.textContent='Retrieved source leads · factual review required';card.append(meta);const links=document.createElement('details');const summary=document.createElement('summary');summary.textContent='Retrieved sources';links.append(summary);for(const url of item.retrieved_urls||[]){if(!/^https?:\/\//.test(url))continue;const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener noreferrer';link.textContent=url;const line=document.createElement('p');line.append(link);links.append(line);}card.append(links);}root.append(card);
 }
}
$('agentWeb').onchange=()=>{$('agentPublicQueryField').hidden=!$('agentWeb').checked;};
$('runHermes').onclick=async()=>{try{needMeeting();const request=$('ask').value.trim();if(!request)throw new Error('Enter a search topic in the Copilot question field.');const public_web=$('agentWeb').checked;const public_query=$('agentPublicQuery').value.trim();if(public_web&&!public_query)throw new Error('Enter the public search terms.');$('runHermes').disabled=true;const job=await api('/api/meetings/'+mid+'/agents/research',{request,public_web,...(public_web?{public_query}:{})});activeHermesJob=job.id;notice('agentStatus','Research queued · sources appear as they arrive.');await refresh();}catch(e){notice('agentStatus',e.message,true);}finally{updateControls();}};
$('cancelHermes').onclick=async()=>{try{if(activeHermesJob)await api('/api/meetings/'+mid+'/agents/'+activeHermesJob+'/cancel',{});await refresh();}catch(e){notice('agentStatus',e.message,true);}};

function selectedCorrection(line){const items=(state?.objects||[]).filter(x=>x.kind==='correction'&&x.segment_id===line.id&&x.source_revision===line.revision&&['draft','approved'].includes(x.status));return items.filter(x=>x.source==='owner_correction').at(-1)||items.filter(x=>x.status==='approved').at(-1)||items.at(-1);}
function renderRefined(){
 const root=$('refinedTranscript'),signature=JSON.stringify([state?.meeting.id,$('showCorrections').checked,$('showAnalysis').checked,$('showTranslation').checked,$('translationTarget').value,state?.transcript,(state?.objects||[]).filter(x=>['correction','translation','note','review','report','agenda','verification','transcript_removal'].includes(x.kind))]);if(root.dataset.signature===signature)return;root.dataset.signature=signature;const position=root.scrollTop,fragment=document.createDocumentFragment();
 for(const line of state?.transcript||[]){if(!$('showCorrections').checked||(state.objects||[]).some(x=>x.kind==='transcript_removal'&&x.layer==='refined'&&x.removed&&x.segment_id===line.id&&x.source_revision===line.revision))continue;const correction=selectedCorrection(line);if(!correction)continue;
  const card=document.createElement('article');card.className='line refined-line';card.dataset.segment=line.id;const [color,tint]=speakerTheme(line);card.style.setProperty('--speaker-color',color);card.style.setProperty('--speaker-tint',tint);card.dataset.initials=line.speaker_name.split(/\s+/).map(x=>x[0]).slice(0,2).join('').toUpperCase();
  const speaker=document.createElement('strong');speaker.className='speaker';speaker.textContent=line.speaker_name;
  const text=document.createElement('p');text.className='transcriptText';text.textContent=correction.corrected_text;
  const meta=document.createElement('small');meta.textContent=(correction.source==='owner_correction'?'Edited by you':correction.status==='approved'?'Accepted correction':'AI correction · draft')+' · '+new Date(state.meeting.started_at*1000+line.start_ms).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})+' · source v'+line.revision;
  const details=document.createElement('details');const label=document.createElement('summary');label.textContent='View original';const provenance=document.createElement('p');provenance.textContent=line.text+'\nSegment '+line.id+' · revision '+line.revision+'\n'+(correction.model_key||'Local owner')+' · '+(correction.note||'');details.append(label,provenance);
  card.append(speaker,text,meta,details);fragment.append(card);
 }
 renderTranslations(fragment);updateRefinedHeading();
 const analyses=(state?.objects||[]).filter(x=>['note','review','report','agenda','verification'].includes(x.kind)&&['model_assessment_not_independent_proof','hermes','background_research','audio_backed_refinement'].includes(x.source)&&x.body);
 if($('showAnalysis').checked)for(const result of analyses){const card=document.createElement('details');card.className='batch-analysis';const title=document.createElement('summary');title.textContent=(MODE[result.mode]?.label||'Meeting')+' · '+(result.command||result.kind)+' · '+(result.status||'draft');const body=document.createElement('p');body.textContent=result.body;const select=document.createElement('button');select.textContent='Select source messages';select.type='button';select.onclick=()=>{selectLayer(result.transcript_layer||'original');transcriptSelection.clear();for(const id of result.input_segment_ids||[]){const line=state.transcript.find(x=>x.id===id);if(line)transcriptSelection.set(id,result.input_segment_revisions?.[id]||line.revision);}syncSelection();openSelection();};card.append(title,body,select);fragment.append(card);}
 if(!fragment.childNodes.length){const p=document.createElement('p');p.className='empty';p.textContent=!$('showCorrections').checked&&!$('showAnalysis').checked&&!$('showTranslation').checked?'Select Corrections, Analysis or Translation above to display results.':'No results for the selected filters yet. Corrections appear as speech settles. Run a Copilot task for analysis.';fragment.append(p);}
 root.replaceChildren(fragment);root.scrollTop=followRefined?root.scrollHeight:position;
}
function setFollow(panel,on){const refined=panel==='refined',button=$(refined?'followRefined':'followTranscript'),root=$(refined?'refinedTranscript':'transcript');if(refined)followRefined=on;else followLive=on;button.setAttribute('aria-pressed',String(on));button.textContent=on?'Follow latest':'Reading history';if(on)root.scrollTop=root.scrollHeight;}
$('followRefined').onclick=()=>setFollow('refined',!followRefined);
$('refinedTranscript').addEventListener('wheel',e=>{if(e.deltaY<0)setFollow('refined',false);},{passive:true});
for(const [id,panel] of [['transcript','transcript'],['refinedTranscript','refined']])$(id).addEventListener('keydown',e=>{if(['PageUp','Home','ArrowUp'].includes(e.key))setFollow(panel,false);});

const taskLabels={translate:'Translation',correct:'Transcript correction',brief:'Live summary',review:'Meeting analysis',verify:'Evidence verification',agenda:'Agenda planning',report:'Full meeting report',chat:'Meeting questions'};
function renderAssignments(){const root=$('taskAssignments');root.replaceChildren();for(const [task,current] of Object.entries(modelData.routes)){const label=document.createElement('label');label.textContent=taskLabels[task]||task;const select=document.createElement('select');select.dataset.task=task;select.setAttribute('aria-label',label.textContent+' model');const available=modelData.models.filter(m=>m.enabled!==false&&m.capability==='chat'&&m.recent_chat_probe&&meetingQualified(m,task)&&modelData.keys[m.provider]!=='missing'&&m.status==='reported_working');for(const m of available){const option=document.createElement('option');option.value=m.key;option.textContent=(m.display_label||m.model)+' · '+m.provider;select.append(option);}if(!available.some(x=>x.key===current)){const option=document.createElement('option');option.value=current;option.textContent=current+' · check connection';option.disabled=true;select.prepend(option);}select.value=current;root.append(label,select);}const catalog=$('catalogModel'),selected=catalog.value;catalog.replaceChildren();for(const m of modelData.models.filter(m=>m.capability==='chat'&&m.status!=='quarantined')){const option=document.createElement('option');option.value=m.key;option.textContent=(m.display_label||m.model)+' · '+m.provider+(m.recent_chat_probe?' · connected':'');catalog.append(option);}if(selected)catalog.value=selected;else catalog.value=modelData.routes.brief;syncCatalog();}
$('saveAssignments').onclick=async()=>{try{const routes=Object.fromEntries([...$('taskAssignments').querySelectorAll('select')].map(x=>[x.dataset.task,x.value]));await api('/api/models/assignments',{routes},'PUT');modelData=await api('/api/models');fillModelPicker();notice('assignmentStatus','Task models saved.');}catch(e){notice('assignmentStatus',e.message,true);}};
$('checkCatalogModel').onclick=async()=>{const button=$('checkCatalogModel');button.disabled=true;notice('catalogModelStatus','Checking with a synthetic phrase…');try{const result=await api('/api/models/probe',{key:$('catalogModel').value});modelData=await api('/api/models');renderAssignments();renderConnections();notice('catalogModelStatus',result.ok?'Connected · '+result.seconds+'s':'Connection failed: '+result.error,!result.ok);}catch(e){notice('catalogModelStatus',e.message,true);}finally{button.disabled=false;}};
$('checkAgents').onclick=async()=>{try{const connections=await api('/api/connections');$('agentConnections').replaceChildren();for(const agent of connections.agents){const row=document.createElement('p');row.className='connection-row';row.textContent=agent.id+' · '+(agent.installed?(agent.mode==='connected'?'Ready to connect with task model':'Export context'):'Not installed');$('agentConnections').append(row);}notice('agentSetupStatus','Connections checked.');}catch(e){notice('agentSetupStatus',e.message,true);}};

function syncCatalog(){const m=modelData.models.find(x=>x.key===$('catalogModel').value);$('catalogLabel').value=m?.display_label||'';$('catalogEnabled').checked=m?.enabled!==false;}
$('catalogModel').onchange=syncCatalog;
$('saveCatalogModel').onclick=async()=>{try{await api('/api/models/library',{key:$('catalogModel').value,label:$('catalogLabel').value,enabled:$('catalogEnabled').checked},'PUT');modelData=await api('/api/models');renderAssignments();fillModelPicker();notice('catalogModelStatus','Model saved.');}catch(e){notice('catalogModelStatus',e.message,true);}};

function styleControls(){
 const ids={newMeeting:'plus',record:'mic',recordSystem:'monitor',pauseCapture:'pause',stop:'square',run:'sparkles',runHermes:'bot',cancelHermes:'square',prepareAgent:'download',followTranscript:'arrow-down',followRefined:'arrow-down',saveSpeaker:'check',saveCorrection:'check',saveProfile:'save',saveAssignments:'save',saveCatalogModel:'save',saveMeetingSettings:'save',saveDocument:'save',newDocument:'plus',save:'save',addPerson:'plus',map:'check',refreshDevices:'refresh-cw',probeModel:'refresh-cw',checkCatalogModel:'refresh-cw',checkAgents:'refresh-cw',downloadShare:'download',tabCopilot:'sparkles',tabNotes:'file-text',tabFiles:'folder',quickStart:'mic',stopSpeech:'square'};
 for(const button of document.querySelectorAll('button')){let icon=ids[button.id];if(button.hasAttribute('data-close')){icon='x';if(button.textContent==='✕')button.textContent='';}if(button.dataset.drawer)icon={profileDrawer:'settings',meetingDrawer:'settings',peopleDrawer:'users',shareDrawer:'share-2',agentsDrawer:'bot'}[button.dataset.drawer];if(button.textContent==='Edit wording')icon='pencil';if(button.textContent==='View original')icon='file-text';if(icon)button.dataset.icon=icon;}
}
styleControls();new MutationObserver(styleControls).observe(document.body,{childList:true,subtree:true});

function resetDocument(){documentId='';documentRevision=0;documentDirty=false;$('docTitle').value='';$('docBody').value='';$('docSharing').value='private';notice('docStatus','');}

$('prepareAgent').onclick=async()=>{try{needMeeting();const response=await fetch('/api/meetings/'+mid+'/share-package',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({document_ids:state.objects.filter(x=>x.kind==='workspace_file'&&x.sharing==='team').map(x=>x.id),include_transcript:true,include_records:true})});if(!response.ok)throw new Error((await response.json()).error);const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download='meeting-agent-context.zip';link.click();setTimeout(()=>URL.revokeObjectURL(url),1500);notice('agentStatus','Context downloaded. Attach it in Codex or Claude. Private files are excluded; review proposed changes before applying them.');}catch(e){notice('agentStatus',e.message,true);}};

// Each panel owns its revision-pinned selection.
const panelSelections={original:new Map(),refined:new Map()};
let transcriptSelection=panelSelections.original,selectionMeeting='',selectionLayer='original';
function selectLayer(layer){selectionLayer=layer;transcriptSelection=panelSelections[layer];}

const actionDialog=document.createElement('dialog');actionDialog.className='compact-dialog';actionDialog.id='selectionActions';
actionDialog.innerHTML='<header><h2>Selected transcript</h2><button type="button" id="closeSelection">Close</button></header><p id="selectionCount"></p><div class="row"><button id="selectionCopy">Copy</button><button id="selectionAgenda">Add to agenda</button><button id="selectionNote">Save note</button><button id="selectionComment">Comment</button><button id="selectionRemove" data-icon="x">Remove</button></div><details open><summary>Copilot tasks</summary><div id="selectionTasks" class="row"></div><p class="hint">Uses the selected layer with links to the original message revisions. Refined suggestions remain drafts. Verification needs independent evidence.</p></details><p id="selectionStatus" role="status"></p>';
document.body.append(actionDialog);
$('closeSelection').onclick=()=>{transcriptSelection.clear();syncSelection();actionDialog.close();};
function selectedLines(){return [...transcriptSelection].map(([id,revision])=>{const line=state?.transcript.find(x=>x.id===id);if(!line)throw new Error('Selected message is no longer available.');transcriptSelection.set(id,line.revision);return line;});}
function selectionText(){return selectedLines().map(x=>x.speaker_name+': '+(selectionLayer==='refined'?(selectedCorrection(x)?.corrected_text||x.text):x.text)).join('\n\n');}
let selectionAnchor=null;
function openSelection(event){if(!transcriptSelection.size)return;notice('selectionStatus','');$('selectionCount').textContent=transcriptSelection.size+' selected · '+selectionLayer;selectionAnchor=event?.currentTarget||document.activeElement;if(actionDialog.open)actionDialog.close();actionDialog.show();const width=Math.min(360,innerWidth-24),height=Math.min(520,innerHeight-24);actionDialog.style.width=width+'px';actionDialog.style.left=Math.max(12,Math.min(event?.clientX||selectionAnchor?.getBoundingClientRect().left||24,innerWidth-width-12))+'px';actionDialog.style.top=Math.max(12,Math.min(event?.clientY||selectionAnchor?.getBoundingClientRect().bottom||100,innerHeight-height-12))+'px';$('closeSelection').focus();}
actionDialog.setAttribute('aria-label','Transcript operations');actionDialog.classList.add('transcript-context-menu');
document.addEventListener('pointerdown',event=>{if(actionDialog.open&&!actionDialog.contains(event.target))actionDialog.close();});
actionDialog.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();actionDialog.close();selectionAnchor?.focus();}});
function syncSelection(){for(const panel of ['transcript','refinedTranscript']){
 const selection=panelSelections[panel==='transcript'?'original':'refined'],root=$(panel),bar=$(panel+'Selection');
 const rows=[...root.querySelectorAll('[data-segment]')],visible=new Set(rows.map(x=>x.dataset.segment));
 for(const id of selection.keys()){if(!visible.has(id))selection.delete(id);else {const current=state?.transcript.find(x=>x.id===id);if(current)selection.set(id,current.revision);}}
 for(const row of rows){const selected=selection.has(row.dataset.segment);row.classList.toggle('selected-message',selected);const box=row.querySelector('.select-message');if(box)box.checked=selected;}
 const count=bar.querySelector('.selection-total');if(count)count.textContent=selection.size?selection.size+' selected':'';
 const box=bar.querySelector('.select-all-messages');if(box){const n=rows.filter(x=>selection.has(x.dataset.segment)).length;box.checked=rows.length>0&&n===rows.length;box.indeterminate=n>0&&n<rows.length;box.disabled=!rows.length;}
 const actions=bar.querySelector('.panel-actions');if(actions)actions.disabled=!selection.size;
}}

for(const panel of ['transcript','refinedTranscript']){
 const bar=$(panel+'Selection');
 const allLabel=document.createElement('label');allLabel.className='bulk-select';const all=document.createElement('input');all.type='checkbox';all.className='select-all-messages';all.dataset.transcriptPanel=panel;all.onchange=()=>{selectLayer(panel==='refinedTranscript'?'refined':'original');for(const row of $(panel).querySelectorAll('[data-segment]')){const line=state?.transcript.find(x=>x.id===row.dataset.segment);if(line){if(all.checked)transcriptSelection.set(line.id,line.revision);else transcriptSelection.delete(line.id);}}syncSelection();};allLabel.append(all,document.createTextNode('Select all'));bar.prepend(allLabel);
 const actions=document.createElement('button');actions.type='button';actions.className='panel-actions';actions.textContent='Actions';actions.dataset.icon='settings';actions.setAttribute('aria-haspopup','dialog');actions.onclick=event=>{selectLayer(panel==='refinedTranscript'?'refined':'original');openSelection(event);};allLabel.after(actions);

 const count=document.createElement('span');count.className='selection-total';bar.append(count);
}
function enhanceSelection(){
 if(selectionMeeting!==mid){selectionMeeting=mid;panelSelections.original.clear();panelSelections.refined.clear();actionDialog.close();}
 for(const row of document.querySelectorAll('[data-segment]')){
  const line=state?.transcript.find(x=>x.id===row.dataset.segment);if(!line)continue;
  const existingCheck=row.querySelector('.select-message');if(existingCheck){existingCheck.setAttribute('aria-label','Select message by '+line.speaker_name);row.setAttribute('aria-label','Message by '+line.speaker_name+'. Press Enter for transcript operations.');continue;}
  const label=document.createElement('label');label.className='message-selection';const check=document.createElement('input');check.type='checkbox';check.className='select-message';check.setAttribute('aria-label','Select message by '+line.speaker_name);check.onchange=()=>{selectLayer(row.closest('#refinedTranscript')?'refined':'original');if(check.checked)transcriptSelection.set(line.id,state.transcript.find(x=>x.id===line.id).revision);else transcriptSelection.delete(line.id);syncSelection();};label.append(check);row.prepend(label);
  row.tabIndex=0;row.setAttribute('aria-haspopup','dialog');row.setAttribute('aria-label','Message by '+line.speaker_name+'. Press Enter for transcript operations.');
  const activate=event=>{if(event.target.closest('button,a,input,label,summary,details,[role=button]')||window.getSelection()?.toString())return;selectLayer(row.closest('#refinedTranscript')?'refined':'original');if(!transcriptSelection.has(line.id)){transcriptSelection.clear();transcriptSelection.set(line.id,state.transcript.find(x=>x.id===line.id).revision);}syncSelection();openSelection(event);};
  row.onclick=activate;row.oncontextmenu=event=>{event.preventDefault();activate(event);};row.onkeydown=event=>{if(event.target===row&&(event.key==='Enter'||event.key===' ')){event.preventDefault();activate(event);}};
 }
 syncSelection();renderDetectedPeople();renderAgendaLinks();
}
const selectionRefresh=refresh;refresh=async function(){await selectionRefresh();enhanceSelection();};
$('selectionCopy').onclick=async()=>{try{await navigator.clipboard.writeText(selectionText());notice('selectionStatus','Copied '+selectionLayer+' wording.');}catch(e){notice('selectionStatus',e.message,true);}};
function showAgendaItem(id){setSidebar('tools',true);toolTab('notesTab');const section=$('meetingStateItems').closest('details');if(section)section.open=true;const card=$('meeting-item-'+id);card?.scrollIntoView({block:'nearest'});card?.focus({preventScroll:true});}
function renderAgendaLinks(){
 for(const panel of ['transcript','refinedTranscript'])for(const row of $(panel).querySelectorAll('[data-segment]')){
  row.querySelector('.agenda-source-links')?.remove();
  const items=(state?.objects||[]).filter(x=>x.kind==='meeting_item'&&x.category==='agenda'&&Object.hasOwn(x.source_revisions||{},row.dataset.segment));
  if(!items.length)continue;const links=document.createElement('div');links.className='agenda-source-links';
  for(const item of items){const button=document.createElement('button');button.type='button';button.className='soft';button.textContent='Agenda · '+item.state;button.title='Open agenda item linked to source revision '+item.source_revisions[row.dataset.segment];button.onclick=()=>showAgendaItem(item.id);links.append(button);}row.append(links);
 }
}
for(const [id,kind] of [['selectionAgenda','agenda'],['selectionNote','note']])$(id).onclick=async()=>{
 const button=$(id);if(button.disabled)return;button.disabled=true;const requestedMeeting=mid;
 try{
  const lines=selectedLines(),body=selectionText();if(!lines.length)throw new Error('Select at least one message.');if(lines.length>20)throw new Error('Save up to 20 messages per note or agenda item.');
  if(body.length>10000)throw new Error('Select a shorter excerpt (up to 10,000 characters).');
  const revisions=Object.fromEntries(lines.map(x=>[x.id,x.revision]));let result;
  if(kind==='agenda'){
   result=(state?.objects||[]).find(x=>x.kind==='meeting_item'&&x.category==='agenda'&&x.body===body&&(x.transcript_layer||'original')===selectionLayer&&Object.keys(x.source_revisions||{}).length===lines.length&&lines.every(line=>x.source_revisions[line.id]===line.revision));
   if(!result)result=await api('/api/meetings/'+requestedMeeting+'/state-items',{category:'agenda',body,source_revisions:revisions,transcript_layer:selectionLayer});
  }else result=await api('/api/meetings/'+requestedMeeting+'/artifacts',{kind:'note',body,source_segment_ids:lines.map(x=>x.id)});
  if(mid!==requestedMeeting)return;await refresh();if(mid!==requestedMeeting)return;
  if(kind==='agenda'){actionDialog.close();showAgendaItem(result.id);status('Added to agenda with source links.');}
  else {notice('selectionStatus','Note saved with source links.');status('Note saved with source links.');}
 }catch(e){if(mid===requestedMeeting)notice('selectionStatus',e.message,true);}
 finally{button.disabled=Boolean(state?.meeting.closed);}
};
for(const [command,label] of [['brief','Summarize'],['chat','Explain'],['review','Review & events'],['correct','Correct wording'],['agenda','Draft agenda'],['verify','Verify with evidence']]){const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=async()=>{try{const lines=selectedLines();const result=await api('/api/meetings/'+mid+'/commands',{command,text:$('ask').value,extract_events:command==='review',model_key:modelData.routes[command],segment_ids:lines.map(x=>x.id),transcript_layer:selectionLayer});notice('selectionStatus',result.body||result.message||'Task queued for selected messages.');setSidebar('tools',true);toolTab('processingPanel');await refresh();}catch(e){notice('selectionStatus',e.message,true);}};$('selectionTasks').append(b);}

$('selectionRemove').onclick=async()=>{try{selectedLines();const selection=transcriptSelection;await api('/api/meetings/'+mid+'/transcript-selection',{revisions:Object.fromEntries(selection),removed:true,layer:selectionLayer});selection.clear();actionDialog.close();await refresh();}catch(e){notice('selectionStatus',e.message,true);}};

function renderDetectedPeople(){
 const root=$('people');if(!state)return;root.replaceChildren();
 const seen=new Set();for(const line of state.transcript){const key=line.participant_id||line.capture_id+':'+line.speaker_cluster;if(seen.has(key))continue;seen.add(key);const b=document.createElement('button');b.type='button';b.textContent=line.speaker_name+' · edit name & vocabulary';b.onclick=()=>{const row=$('transcript').querySelector('[data-segment="'+CSS.escape(line.id)+'"]');row?.querySelector('.speaker')?.click();};root.append(b);}
 for(const person of state.objects.filter(x=>x.kind==='participant'&&!seen.has(x.id))){const name=document.createElement('p');name.textContent=person.name+' · no assigned speech';root.append(name);}
 const note=document.createElement('p');note.className='hint';note.textContent='Names apply to the selected message. Acoustic speaker separation is not enabled in this installation; one anonymous label does not mean one person. Naming a message does not train or enroll a voice.';root.append(note);
}
const priorUpdateControls=updateControls;updateControls=function(){priorUpdateControls();$('refinedTranscript').setAttribute('aria-label',(MODE[state?.meeting.mode||$('mode').value]?.label||'Meeting')+' corrections and analysis');};
enhanceSelection();

for(const id of ['showCorrections','showAnalysis'])$(id).onchange=()=>{renderRefined();enhanceSelection();};
const processingTab=document.createElement('button');processingTab.id='tabProcessing';processingTab.type='button';processingTab.textContent='Processing';processingTab.dataset.panel='processingPanel';processingTab.setAttribute('role','tab');processingTab.setAttribute('aria-controls','processingPanel');processingTab.setAttribute('aria-selected','false');processingTab.onclick=()=>{toolTab('processingPanel');renderProcessing();};processingTab.tabIndex=-1;processingTab.onkeydown=e=>{const tabs=[...document.querySelectorAll('[data-panel]')],index=tabs.indexOf(processingTab);if(['ArrowRight','ArrowLeft','Home','End'].includes(e.key)){e.preventDefault();const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(index+(e.key==='ArrowRight'?1:tabs.length-1))%tabs.length;toolTab(tabs[next].dataset.panel);tabs[next].focus();}};document.querySelector('.tool-tabs').append(processingTab);
const processingPanel=document.createElement('section');processingPanel.id='processingPanel';processingPanel.className='tool-panel';processingPanel.hidden=true;processingPanel.setAttribute('role','tabpanel');processingPanel.setAttribute('aria-labelledby','tabProcessing');$('copilotTab').parentElement.append(processingPanel);
function renderProcessing(){processingPanel.replaceChildren();const heading=document.createElement('h3');heading.textContent='Processing activity';processingPanel.append(heading);for(const job of (state?.objects||[]).filter(x=>x.kind==='job').slice().reverse()){const item=document.createElement('details');const summary=document.createElement('summary');summary.textContent=(job.command||'Task')+' · '+job.status;const text=document.createElement('p');text.textContent=(job.error||job.model_key||'')+'\n'+(job.segment_ids?.length||0)+' explicitly selected source messages';item.append(summary,text);if(job.command==='translate'&&['blocked','interrupted','failed'].includes(job.status)){const retry=document.createElement('button');retry.type='button';retry.textContent='Retry translation';retry.onclick=async()=>{retry.disabled=true;try{await api('/api/meetings/'+mid+'/commands',{command:'translate',target_language:job.target_language,segment_ids:job.segment_ids,model_key:modelData.routes.translate});await refresh();}catch(e){text.textContent=e.message;retry.disabled=false;}};item.append(retry);}processingPanel.append(item);}const note=document.createElement('p');note.className='hint';const policy=state?.behavior_profile;note.textContent=policy?policy.name+' · correction delay '+(policy.correction_settle_ms/1000)+'s · up to '+policy.correction_batch_size+' messages per batch. Focus: '+policy.extraction_fields.join(', ')+'. Memory requires approval. This delay measures recognition stability, not semantic turn completion.':'Select a meeting to see its processing policy.';processingPanel.append(note);}
const processingRefresh=refresh;refresh=async function(){await processingRefresh();renderProcessing();};

$('modeBadge').onclick=()=>{openDrawer('profileDrawer');$('meetingPreferences').open=true;};$('modeBadge').title='Review meeting purpose, assistant role, and automatic processing';

function renderAgentSetup(){
 const root=$('agentFiles');root.replaceChildren();const grant=state?.objects.find(x=>x.kind==='agent_access');
 $('connectMeetingAgent').disabled=!state||!consentGranted(state.meeting,'processing_consent_confirmed');
 $('disconnectMeetingAgent').disabled=!grant?.enabled;
 $('agentConnectionConfig').value='';
 for(const file of (state?.objects||[]).filter(x=>x.kind==='workspace_file'&&x.sharing==='team')){
  const label=document.createElement('label');label.className='check';const box=document.createElement('input');box.type='checkbox';box.value=file.id;box.checked=grant?.document_ids?.includes(file.id)||false;label.append(box,document.createTextNode(file.title||'Shared file'));root.append(label);
 }
 notice('agentSetupStatus',!state?'Select a meeting first.':!consentGranted(state.meeting,'processing_consent_confirmed')?'Enable AI processing in Settings first.':grant?.enabled?'Meeting access enabled. Reconnect to copy its configuration.':'Connect to share this meeting; disconnect revokes future reads.');
}
$('connectMeetingAgent').onclick=async()=>{try{needMeeting();const result=await api('/api/meetings/'+mid+'/agent-access',{enabled:true,document_ids:[...$('agentFiles').querySelectorAll('input:checked')].map(x=>x.value)},'PUT');$('agentConnectionConfig').value=JSON.stringify(result.config,null,2);$('disconnectMeetingAgent').disabled=false;notice('agentSetupStatus','Connection ready. Add it to your agent, then ask it to read this meeting and return a draft.');await refresh();}catch(e){notice('agentSetupStatus',e.message,true);}};
$('disconnectMeetingAgent').onclick=async()=>{try{await api('/api/meetings/'+mid+'/agent-access',{enabled:false,document_ids:[]},'PUT');await refresh();renderAgentSetup();notice('agentSetupStatus','Disconnected. Future reads and draft submissions are blocked.');}catch(e){notice('agentSetupStatus',e.message,true);}};
$('copyAgentConnection').onclick=async()=>{try{if(!$('agentConnectionConfig').value)throw new Error('Connect this meeting first.');await navigator.clipboard.writeText($('agentConnectionConfig').value);notice('agentSetupStatus','Connection copied.');}catch(e){notice('agentSetupStatus',e.message,true);}};
const baseAgentActivity=renderAgentActivity;
function appendEventSources(card,item){
 if(!item.source_quotes?.length)return;
 const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent='Source excerpts';details.append(summary);
 for(const source of item.source_quotes){const line=document.createElement('p');line.dir='auto';line.textContent=source.quote+' · '+source.segment_id+' v'+source.source_revision+' · '+source.source_layer+(source.correction_id?' · correction '+source.correction_id+' ('+source.correction_status+')':'');details.append(line);}
 const note=document.createElement('small');note.textContent='Accepting this draft does not confirm a meeting decision or execute an action.';details.append(note);card.append(details);
}
renderAgentActivity=function(){baseAgentActivity();for(const item of (state?.objects||[]).filter(x=>x.kind==='agent_proposal').slice().reverse()){
 const card=document.createElement('article');card.className='artifact';const title=document.createElement('h3');title.textContent=item.title+' · '+item.status;const body=document.createElement('p');body.textContent=item.body;card.append(title,body);
 appendEventSources(card,item);
 if(item.status==='draft')for(const [value,label,icon] of [['approved','Accept draft','check'],['rejected','Dismiss','x']]){const button=document.createElement('button');button.type='button';button.textContent=label;button.dataset.icon=icon;button.onclick=async()=>{try{await api('/api/meetings/'+mid+'/agent-proposals/'+item.id,{status:value},'PATCH');await refresh();}catch(e){notice('agentStatus',e.message,true);}};card.append(button);}
 $('copilotResults').append(card);
}};
// MCP uses the same SQLite authority in a separate process; periodically receive its drafts.
setInterval(()=>{if(mid&&state?.objects.some(x=>x.kind==='agent_access'&&x.enabled))refresh().catch(e=>notice('agentStatus',e.message,true));},8000);

const outcomeStates={goal:['open','achieved','dropped'],agenda:['queued','active','paused','done','skipped'],question:['open','answered','deferred'],decision:['proposed','confirmed','withdrawn'],action:['proposed','accepted','in_progress','done','cancelled'],risk:['open','mitigated','closed'],topic:['open','discussed']};
$('stateItemKind').onchange=()=>{$('agendaMinutes').disabled=$('stateItemKind').value!=='agenda';};
$('addStateItem').onclick=async()=>{try{needMeeting();const category=$('stateItemKind').value;await api('/api/meetings/'+mid+'/state-items',{category,body:$('stateItemBody').value.trim(),expected_minutes:category==='agenda'&&$('agendaMinutes').value?Number($('agendaMinutes').value):null});$('stateItemBody').value='';await refresh();notice('stateItemStatus','Item saved.');}catch(e){notice('stateItemStatus',e.message,true);}};
function renderMeetingState(){const root=$('meetingStateItems');root.replaceChildren();$('addStateItem').disabled=!state||state.meeting.closed;
 for(const item of (state?.objects||[]).filter(x=>x.kind==='meeting_item')){const card=document.createElement('article');card.className='artifact';card.id='meeting-item-'+item.id;card.tabIndex=-1;const title=document.createElement('strong');title.textContent=item.category+' · '+item.body;const picker=document.createElement('select');picker.setAttribute('aria-label','Status for '+item.body);for(const status of outcomeStates[item.category]||[])picker.add(new Option(status.replaceAll('_',' '),status));picker.value=item.state;picker.onchange=async()=>{try{await api('/api/meetings/'+mid+'/state-items/'+item.id,{revision:item.revision,state:picker.value},'PATCH');await refresh();}catch(e){picker.value=item.state;notice('stateItemStatus',e.message,true);}};card.append(title,picker);
 if(item.category==='agenda'){const timer=document.createElement('p');timer.className='hint';timer.dataset.agendaStarted=item.started_at||'';timer.dataset.agendaElapsed=item.elapsed_seconds||0;timer.dataset.agendaBudget=item.expected_minutes||'';card.append(timer);}root.append(card);
 }updateAgendaTimers();}
function updateAgendaTimers(){for(const timer of document.querySelectorAll('[data-agenda-elapsed]')){const seconds=Number(timer.dataset.agendaElapsed)+(timer.dataset.agendaStarted?Math.max(0,Date.now()/1000-Number(timer.dataset.agendaStarted)):0);timer.textContent=Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0')+(timer.dataset.agendaBudget?' / '+timer.dataset.agendaBudget+' min':'');}}
const stateRefresh=refresh;refresh=async function(){await stateRefresh();renderMeetingState();};
setInterval(updateAgendaTimers,1000);
// Compact persistent workspace layout; divider supports pointer and keyboard input.
const layoutDesk=document.querySelector('.desk'),split=$('transcriptSplit'),divider=$('transcriptDivider');
let splitPercent=50;
function saveLayout(){try{localStorage.setItem('meeting-layout',JSON.stringify({history:!layoutDesk.classList.contains('history-collapsed'),tools:!layoutDesk.classList.contains('tools-collapsed'),vertical:split.classList.contains('side-by-side'),split:splitPercent}));}catch{}}
function resizeSplit(value){splitPercent=Math.max(20,Math.min(80,value));split.style.setProperty('--split',splitPercent+'%');divider.setAttribute('aria-valuenow',String(Math.round(splitPercent)));saveLayout();}
function setSidebar(which,visible){layoutDesk.classList.toggle(which+'-collapsed',!visible);$(which==='history'?'historyRail':'toolsRail').hidden=!visible;$(which==='history'?'toggleHistory':'toggleTools').setAttribute('aria-expanded',String(visible));saveLayout();}
function setSplitView(vertical){split.classList.toggle('side-by-side',vertical);$('toggleLayout').setAttribute('aria-pressed',String(vertical));$('toggleLayout').textContent=vertical?'Stacked':'Side by side';divider.setAttribute('aria-orientation',vertical?'vertical':'horizontal');saveLayout();}
$('toggleHistory').onclick=()=>setSidebar('history',layoutDesk.classList.contains('history-collapsed'));
$('toggleTools').onclick=()=>{const show=layoutDesk.classList.contains('tools-collapsed');setSidebar('tools',show);if(show)$('minimizeCopilot').focus();};
$('minimizeCopilot').onclick=()=>{setSidebar('tools',false);$('toggleTools').focus();};
$('toolsRail').addEventListener('keydown',event=>{if(event.key==='Escape'){setSidebar('tools',false);$('toggleTools').focus();}});
$('toggleLayout').onclick=()=>setSplitView(!split.classList.contains('side-by-side'));
divider.onpointerdown=event=>{if(event.button!==0)return;event.preventDefault();divider.setPointerCapture(event.pointerId);};
divider.onpointermove=event=>{if(!divider.hasPointerCapture(event.pointerId))return;const box=split.getBoundingClientRect(),vertical=split.classList.contains('side-by-side');resizeSplit(100*(vertical?event.clientX-box.left:event.clientY-box.top)/(vertical?box.width:box.height));};
divider.onpointerup=event=>{if(divider.hasPointerCapture(event.pointerId))divider.releasePointerCapture(event.pointerId);};
divider.onkeydown=event=>{const directions=split.classList.contains('side-by-side')?['ArrowLeft','ArrowRight']:['ArrowUp','ArrowDown'];if([...directions,'Home','End'].includes(event.key)){event.preventDefault();resizeSplit(event.key==='Home'?20:event.key==='End'?80:splitPercent+(event.key===directions[0]?-5:5));}};
try{const saved=JSON.parse(localStorage.getItem('meeting-layout')||'null');if(saved){setSidebar('history',saved.history!==false);setSidebar('tools',saved.tools!==false);setSplitView(saved.vertical===true);if(Number.isFinite(saved.split))resizeSplit(saved.split);}}catch{}

setSidebar('tools',false);
// Unified capture controls preserve independent microphone and system ASR lanes.
try{const saved=JSON.parse(localStorage.getItem('capture-sources')||'null');if(saved){$('captureMic').checked=saved.mic!==false;$('captureOnline').checked=saved.online===true;if(typeof saved.native==='boolean')$('captureNative').checked=saved.native;}}catch{}
function updateCaptureChoice(){const mic=$('captureMic').checked,online=$('captureOnline').checked;$('record').textContent='Record';$('record').title=mic&&online?'Microphone + shared audio':online?'Shared audio only':'Microphone only';try{localStorage.setItem('capture-sources',JSON.stringify({mic,online,native:$('captureNative').checked}));}catch{}updateControls();}
$('captureMic').onchange=updateCaptureChoice;$('captureOnline').onchange=updateCaptureChoice;$('captureNative').onchange=updateCaptureChoice;
let nativeAvailable=false;
api('/api/native-capture').then(result=>{nativeAvailable=result.available;let saved;try{saved=JSON.parse(localStorage.getItem('capture-sources')||'null');}catch{}if(nativeAvailable&&typeof saved?.native!=='boolean')$('captureNative').checked=true;if(!nativeAvailable)$('captureNative').checked=false;updateControls();}).catch(()=>{});
$('captureOptions').onclick=()=>{const show=$('captureSources').hidden;$('captureSources').hidden=!show;$('captureOptions').setAttribute('aria-expanded',String(show));};
$('captureSources').onkeydown=e=>{if(e.key==='Escape'){$('captureSources').hidden=true;$('captureOptions').setAttribute('aria-expanded','false');$('captureOptions').focus();}};
$('record').onclick=async()=>{try{$('captureSources').hidden=true;$('captureOptions').setAttribute('aria-expanded','false');if(!$('captureNative').checked){await startAudio($('captureOnline').checked,$('captureMic').checked);return;}needMeeting();nativeStarting=true;updateControls();try{const sources=[];if($('captureMic').checked)sources.push('microphone');if($('captureOnline').checked)sources.push('system');const choice=$('captureRefinement').value;await api('/api/meetings/'+mid+'/native-capture/start',{sources,...(choice==='default'?{}:{refinement_model:choice==='off'?'':choice})});await refresh();}finally{nativeStarting=false;updateControls();}}catch(e){status(e.message,true);}};
const browserStop=$('stop').onclick;$('stop').onclick=async()=>{if(!nativeCaptureActive()){return browserStop?.();}try{await api('/api/meetings/'+mid+'/native-capture/stop',{});$('audioState').textContent='Stopping native capture and saving final words…';await refresh();}catch(e){status(e.message,true);}};
function renderCaptureRefinement(busy){const select=$('captureRefinement');if(!select)return;const previous=select.value||'default';const approved=new Set(state?.meeting.allowed_providers||[]);const options=[['default','Configured default'],['off','Off']];for(const model of modelData?.models||[]){if(model.capability==='stt'&&model.enabled&&model.recent_stt_probe&&approved.has(model.provider)){options.push([model.key,model.model]);}}const signature=JSON.stringify(options);if(select.dataset.signature!==signature){select.replaceChildren(...options.map(([value,label])=>new Option(label,value)));select.value=options.some(([value])=>value===previous)?previous:'default';select.dataset.signature=signature;}select.disabled=busy||!nativeAvailable||!$('captureNative').checked||!state?.meeting.processing_consent_confirmed;}
const captureControls=updateControls;updateControls=function(){captureControls();const busy=activeAudio();renderCaptureRefinement(busy);$('captureOptions').disabled=busy;for(const id of ['captureMic','captureOnline'])$(id).disabled=busy;$('captureNative').disabled=busy||!nativeAvailable;if(nativeCaptureActive()){$('audioState').textContent=nativeCaptureJob()?.status==='stopping'?'Saving final words from native audio…':'Native audio connected or connecting. Stop to save final words.';$('pauseCapture').disabled=true;}else if(!busy&&nativeCaptureJob()?.status==='blocked'){$('audioState').textContent='Native capture ended without confirmation. Check the audio devices and speech service.';}else if(!busy&&nativeCaptureJob()?.status==='completed'){$('audioState').textContent='Native audio stopped. Final transcript flushed.';}$('record').disabled=$('record').disabled||(!$('captureMic').checked&&!$('captureOnline').checked);$('pauseCapture').disabled=$('pauseCapture').disabled||capturePaused;$('pauseCapture').textContent='Pause';renderVoiceActivity();syncAudioMeters();};
function renderVoiceActivity(){const phase=participantPlayback?'speaking':capturePaused?'paused':stopping&&activeAudio()?'processing':anyRecording()?'listening':audioStarting||activeAudio()?'connecting':'idle';const orb=$('liveVoiceAvatar');orb.dataset.state=phase;orb.title='Audio '+phase;$('dotCharacter').dataset.state=phase;}
// Lightweight SVG adaptations of the four characters supplied in dots_app (1).tsx.
const dotCharacters=[['felipe','Felipe','#238cf1'],['todd','Todd','#8ed414'],['alfred','Alfred','#ffcf19'],['jojo','Jojo','#ff3c9e']];
function dotSVG(id,color,instance="choice"){const gradientId="dot-"+instance+"-"+id;const eyes=id==='felipe'?'<circle cx="38" cy="54" r="3"/><circle cx="62" cy="54" r="3"/>':'<g fill="white"><circle cx="36" cy="48" r="10"/><circle cx="64" cy="48" r="10"/></g><circle cx="38" cy="49" r="4"/><circle cx="62" cy="49" r="4"/>';const accessory={felipe:'<path d="M17 30Q18 8 54 11Q80 12 84 27Q65 35 17 30Z"/><path d="M45 12l-2-7" stroke="#191c27" stroke-width="5"/>',todd:'',alfred:'<g fill="none" stroke="#191c27" stroke-width="3"><circle cx="36" cy="48" r="13"/><circle cx="64" cy="48" r="13"/><path d="M49 48h2"/></g><path d="M50 77L36 68v18ZM50 77l14-9v18Z"/>',jojo:'<path d="M22 39h24v16Q33 65 25 53ZM54 39h24l-3 14Q64 65 54 55Z"/><path d="M46 45h8" stroke="#191c27" stroke-width="4"/>'}[id];return '<svg viewBox="0 0 100 100" aria-hidden="true"><defs><radialGradient id="'+gradientId+'" cx="30%" cy="20%" r="85%"><stop stop-color="#ffffff" stop-opacity=".65"/><stop offset=".5" stop-color="'+color+'"/><stop offset="1" stop-color="'+color+'" stop-opacity=".85"/></radialGradient></defs><ellipse cx="50" cy="91" rx="30" ry="5" fill="#253047" opacity=".14"/><circle cx="50" cy="52" r="37" fill="url(#'+gradientId+')"/><g fill="#191c27">'+eyes+accessory+'</g></svg>';}
function chooseDot(id){const dot=dotCharacters.find(x=>x[0]===id)||dotCharacters[0];$('dotCharacter').innerHTML=dotSVG(dot[0],dot[2],'launcher');$('toggleTools').setAttribute('aria-label',dot[1]+' · open or close copilot');for(const button of $('dotChoices').querySelectorAll('button'))button.setAttribute('aria-pressed',String(button.dataset.dot===dot[0]));try{localStorage.setItem('meeting-dot',dot[0]);}catch{}}
for(const [id,name,color] of dotCharacters){const button=document.createElement('button');button.type='button';button.dataset.dot=id;button.setAttribute('aria-label','Choose '+name);button.innerHTML=dotSVG(id,color)+'<span>'+name+'</span>';button.onclick=()=>{chooseDot(id);$('dotChoices').hidden=true;$('chooseDot').setAttribute('aria-expanded','false');};$('dotChoices').append(button);}
$('chooseDot').onclick=()=>{const show=$('dotChoices').hidden;$('dotChoices').hidden=!show;$('chooseDot').setAttribute('aria-expanded',String(show));};
try{chooseDot(localStorage.getItem('meeting-dot'));}catch{chooseDot('felipe');}
updateCaptureChoice();
// Translation drafts retain the exact source revision used by the model.
function updateRefinedHeading(){const labels=[];if($('showCorrections').checked)labels.push('Corrections');if($('showAnalysis').checked)labels.push('Analysis');if($('showTranslation').checked)labels.push('Translation');$('transcriptTitle').textContent=labels.join(' · ')||'Processed transcript';}
function renderTranslations(fragment){
 if(!$('showTranslation').checked)return;
 for(const line of state?.transcript||[]){const item=state.objects.findLast(x=>x.kind==='translation'&&x.segment_id===line.id&&x.source_revision===line.revision&&x.target_language===$('translationTarget').value);if(!item)continue;
  const card=document.createElement('article');card.className='line translation-line';const [color,tint]=speakerTheme(line);card.style.setProperty('--speaker-color',color);card.style.setProperty('--speaker-tint',tint);card.dataset.initials=line.speaker_name.split(/\s+/).map(x=>x[0]).slice(0,2).join('').toUpperCase();
  const name=document.createElement('strong');name.textContent=line.speaker_name;const text=document.createElement('p');text.className='transcriptText';text.dir='auto';text.textContent=item.text;
  const meta=document.createElement('small');meta.textContent='Translation · '+$('translationTarget').selectedOptions[0].textContent+' · source v'+item.source_revision;
  const source=document.createElement('details');const label=document.createElement('summary');label.textContent='View original';const original=document.createElement('p');original.dir='auto';original.textContent=item.source_text+'\n'+item.model_key;source.append(label,original);
  const copy=document.createElement('button');copy.type='button';copy.textContent='Copy translation';copy.onclick=async()=>{try{await navigator.clipboard.writeText(item.text);copy.textContent='Copied';}catch{notice('translationStatus','Clipboard unavailable. Select the translation text to copy.',true);}};card.append(name,text,meta,source,copy);fragment.append(card);
 }
}
async function saveTranslationSettings(){if(!mid){$('showTranslation').checked=false;notice('translationStatus','Create or open a meeting first.');return;}translationSettingsBusy=true;try{await api('/api/meetings/'+mid+'/translation-settings',{enabled:$('showTranslation').checked,target_language:$('translationTarget').value},'PUT');translationNextAt=0;await refresh();notice('translationStatus',$('showTranslation').checked?'Translation enabled for stable speech.':'Translation off.');}catch(e){notice('translationStatus',e.message,true);}finally{translationSettingsBusy=false;}renderRefined();}
$('showTranslation').onchange=saveTranslationSettings;$('translationTarget').onchange=saveTranslationSettings;
const translationRefresh=refresh;refresh=async function(){await translationRefresh();if(state&&!translationSettingsBusy){$('showTranslation').checked=Boolean(state.meeting.translation_target);if(state.meeting.translation_target)$('translationTarget').value=state.meeting.translation_target;}renderRefined();enhanceSelection();updateRefinedHeading();renderLinkedComments();
 const dispatch=(state?.objects||[]).findLast(x=>x.kind==='translation_dispatch');
 if(dispatch&&state?.meeting.translation_target)notice('translationStatus',dispatch.status==='blocked'?'Translation paused: '+friendlyError(dispatch.error):'Translation follows stable speech on the local server.',dispatch.status==='blocked');
};
// Stable-revision translation runs in the existing server job queue.
// Closing or backgrounding this page no longer stops translation dispatch.
// Each capture lane feeds a visual meter only: no output, mixing or new permission.
function syncAudioMeters(){
 const active=streams.filter(s=>s.getAudioTracks().some(t=>t.readyState==='live'));
 for(const [stream,item] of audioMeters)if(!active.includes(stream)){item.source.disconnect();item.analyser.disconnect();audioMeters.delete(stream);}
 if(!active.length){if(meterFrame)cancelAnimationFrame(meterFrame);meterFrame=0;meterLevel=0;$('liveVoiceAvatar').style.setProperty('--sound-level','0');if(meterContext){meterContext.close().catch(()=>{});meterContext=null;}return;}
 const Audio=window.AudioContext||window.webkitAudioContext;if(!Audio)return;
 try{if(!meterContext)meterContext=new Audio();meterContext.resume().catch(()=>{});for(const stream of active){if(audioMeters.has(stream))continue;const source=meterContext.createMediaStreamSource(stream),analyser=meterContext.createAnalyser();analyser.fftSize=256;source.connect(analyser);audioMeters.set(stream,{source,analyser,data:new Uint8Array(256)});}if(!meterFrame)meterFrame=requestAnimationFrame(drawAudioLevel);}catch{/* Meter failure must not stop capture. */}
}
function drawAudioLevel(){meterFrame=0;let level=0;for(const {analyser,data} of audioMeters.values()){analyser.getByteTimeDomainData(data);let sum=0;for(const sample of data)sum+=((sample-128)/128)**2;level=Math.max(level,Math.sqrt(sum/data.length));}meterLevel=meterLevel*.7+Math.min(1,level*5)*.3;$('liveVoiceAvatar').style.setProperty('--sound-level',meterLevel.toFixed(3));if(audioMeters.size)meterFrame=requestAnimationFrame(drawAudioLevel);}
const commentEditor=document.createElement('dialog');commentEditor.className='compact-dialog';commentEditor.innerHTML='<form id="commentForm"><header><h2>Add comment</h2><button type="button" id="closeComment" aria-label="Close comment">×</button></header><label for="commentText">Comment on selected messages</label><textarea id="commentText" required maxlength="10000" rows="4"></textarea><button type="submit">Save comment</button><p id="commentStatus" role="status"></p></form>';document.body.append(commentEditor);
let commentSources=[],commentLayer='original';
$('selectionComment').onclick=()=>{try{commentSources=selectedLines().map(x=>x.id);commentLayer=selectionLayer;$('commentText').value='';notice('commentStatus','');actionDialog.close();commentEditor.showModal();$('commentText').focus();}catch(e){notice('selectionStatus',e.message,true);}};
$('closeComment').onclick=()=>commentEditor.close();
$('commentForm').onsubmit=async e=>{e.preventDefault();try{await api('/api/meetings/'+mid+'/artifacts',{kind:'comment',body:$('commentText').value,source_segment_ids:commentSources,transcript_layer:commentLayer});commentEditor.close();await refresh();}catch(error){notice('commentStatus',error.message,true);}};
function renderLinkedComments(){for(const panel of ['transcript','refinedTranscript'])for(const row of $(panel).querySelectorAll('[data-segment]')){
 row.querySelectorAll('.linked-review').forEach(x=>x.remove());const layer=panel==='transcript'?'original':'refined';
 for(const item of state?.objects||[]){const comment=item.kind==='comment'&&item.source_segment_ids?.includes(row.dataset.segment)&&(item.transcript_layer||'original')===layer;const analysis=item.input_segment_ids?.includes(row.dataset.segment)&&item.body&&(item.transcript_layer||'original')===layer;if(!comment&&!analysis)continue;
 const details=document.createElement('details');details.className='linked-review';const label=document.createElement('summary');label.textContent=(comment?'Comment':item.command||item.kind)+' · source v'+(item.source_segment_revisions||item.input_segment_revisions||{})[row.dataset.segment];const body=document.createElement('p');body.dir='auto';body.textContent=item.body;details.append(label,body);row.append(details);
 }
}}

updateRefinedHeading();

async function refreshBuildStatus(){
  const label=$('buildStatus');if(!label)return;
  try{const health=await api('/health'),build=health.build;
    label.textContent=build.restart_required?'Source changed · restart after recording stops.':'Build '+(build.commit||'unversioned').slice(0,8)+' · source matches startup';
    label.classList.toggle('error',Boolean(build.restart_required));
  }catch(error){label.textContent='Build status unavailable.';}
}
refreshBuildStatus();
window.addEventListener('focus',()=>{if($('profileDrawer').open)refreshBuildStatus();});
$('prepareFollowup').onclick=async()=>{
 const button=$('prepareFollowup');if(button.disabled)return;button.disabled=true;
 try{
  needMeeting();const requestMid=mid,rows=selectedLines();
  const sources=Object.fromEntries(rows.map(x=>[x.id,x.revision]));
  const start=$('followupStart').value,end=$('followupEnd').value;
  const payload={source_revisions:sources};
  if(start||end){if(!start||!end)throw new Error('Choose both calendar times.');payload.starts_at=new Date(start).toISOString();payload.ends_at=new Date(end).toISOString();}
  const draft=await api('/api/meetings/'+requestMid+'/followup-drafts',payload);
  if(mid!==requestMid)return;
  const root=$('followupDownloads');root.replaceChildren();
  for(const [format,label] of [['eml','Download email draft'],...(draft.starts_at?[['ics','Download calendar draft']]:[])]){
   const link=document.createElement('a');link.textContent=label;link.href='/api/meetings/'+mid+'/followup-drafts/'+encodeURIComponent(draft.id)+'/download?format='+format;link.download='meeting-followup.'+format;root.append(link);
  }
  notice('followupStatus','Draft ready. Review it in your email or calendar app before sending.');
 }catch(error){notice('followupStatus',error.message,true);}finally{button.disabled=false;}
};
