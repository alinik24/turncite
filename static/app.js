'use strict';
const $=id=>document.getElementById(id);
const MODE={
  group_meeting:{label:'Group meeting',hint:'Separate decisions, proposals, unresolved questions, and actions. Keep ownership and deadlines tied to what participants actually said.',persona:'facilitator',command:'brief',personas:{facilitator:'Facilitator',scribe:'Scribe',strategist:'Strategist'}},
  class_notes:{label:'Class notes',hint:'Organize concepts, definitions, examples, questions, and study follow-ups. Keep explanations distinct from the source discussion.',persona:'tutor',command:'report',personas:{tutor:'Tutor',scribe:'Scribe'}},
  skeptical_verifier:{label:'Skeptical verification',hint:'Check assumptions and contradictions. Use supplied evidence for factual checks and say when the record is insufficient.',persona:'skeptical_reviewer',command:'verify',personas:{skeptical_reviewer:'Skeptical reviewer',facilitator:'Facilitator'}},
  clarification:{label:'Clarification and onboarding',hint:'Find ambiguous terms and missing context, then suggest focused, neutral questions without answering for the speaker.',persona:'clarification_guide',command:'chat',personas:{clarification_guide:'Clarification guide',tutor:'Tutor'}},
  predictive:{label:'Predictive planning',hint:'Draft likely implications, dependencies, risks, and open questions. Predictions stay separate from observations and are never presented as facts.',persona:'strategist',command:'review',personas:{strategist:'Strategist',facilitator:'Facilitator'}}
};
let mid='',state=null,eventSocket=null,audioSocket=null,recorder=null,systemSocket=null,systemRecorder=null,streams=[],audioContext=null,stopping=false,audioStarting=false;
let capturePaused=false,lastCaptureWithSystem=false,lastCaptureWithMic=true,captureAttempt=0;
let modelData={models:[],routes:{},keys:{},unresolved:[]},observedSegments=new Map(),submittedCorrections=new Set(),correctionBusy=false,predictionBusy=false;
let selectedMemoryIds=new Set(),selectedSeriesGoalIds=new Set();
const PREP_TEMPLATES={
  group_meeting:['Agree on the meeting outcome','List decisions that need an owner','Review open actions and due dates'],
  class_notes:['Set a learning goal','List terms or concepts to clarify','Reserve questions for review'],
  skeptical_verifier:['Write the claim to test','Collect primary evidence','List assumptions and possible counterexamples'],
  clarification:['Describe the audience’s starting context','List terms that need a definition','Choose what successful onboarding looks like'],
  predictive:['Set the planning horizon','Record known constraints','Name the decision date or trigger']
};
let prepItems=[],prepMode='group_meeting',prepEdited=false,prepMeetingId='',prepSaving=false;
let speechVoices=[],audioChunksSent=0,asrMessagesReceived=0,lastAsrMessageAt=0;
let correctionNextAt=0,predictionLastAt=0,predictionLastSignature='',automationTimer=null;
const wsURL=path=>(location.protocol==='https:'?'wss://':'ws://')+location.host+path;
function perfNow(){return globalThis.performance?.now?.()??Date.now();}
function status(message,error=false){$('status').textContent=message;$('status').className=error?'error':'muted';$('statusDot').style.background=error?'var(--danger)':mid?'var(--accent)':'#718096';}
function renderStreamHealth(){const root=$('streamHealth');if(!root)return;if(nativeCaptureActive()){root.textContent='Native audio · independent capture lanes. Final transcript health is reported in meeting activity.';return;}if(!audioSocket&&!systemSocket){root.textContent=audioChunksSent||asrMessagesReceived?'Last local stream · '+audioChunksSent+' audio chunks · '+asrMessagesReceived+' ASR messages. Audio is not archived.':'Stream health: idle. No audio is being sent.';return;}const age=lastAsrMessageAt?Math.max(0,(perfNow()-lastAsrMessageAt)/1000).toFixed(1)+'s ago':'waiting for first ASR response';const queued=Math.max(0,Math.round(((audioSocket?.bufferedAmount||0)+(systemSocket?.bufferedAmount||0))/1024));root.textContent='Local ASR · '+asrMessagesReceived+' updates · '+audioChunksSent+' audio chunks sent · latest '+age+' · browser send queue '+queued+' KB. This is transport health, not speech-to-text latency or accuracy.';}
function populateSpeechVoices(){const select=$('speechVoice'),synth=window.speechSynthesis;if(!select)return;speechVoices=(synth?.getVoices?.()||[]).filter(voice=>voice.localService===true);const previous=select.value;select.replaceChildren(new Option('Choose a local voice…',''));speechVoices.forEach((voice,index)=>select.add(new Option(voice.name+' · '+voice.lang,String(index))));if(speechVoices[Number(previous)])select.value=previous;}
function speakDraft(text){const synth=window.speechSynthesis,Utterance=window.SpeechSynthesisUtterance;if(!synth||!Utterance){$('voiceState').textContent='Speech playback is not available in this browser. The saved text remains available.';return;}if(activeAudio()){status('Stop microphone and shared-audio capture before voice playback to prevent feedback.',true);return;}const content=String(text||'').trim();if(!content)return;const voice=speechVoices[Number($('speechVoice').value)];if(!voice){$('voiceState').textContent='Choose an installed local voice. Remote speech services are not used.';return;}synth.cancel();const utterance=new Utterance(content);utterance.voice=voice;utterance.lang=voice.lang||navigator.language||'en';utterance.onstart=()=>{$('voiceState').textContent='Speaking a saved assistant draft with the selected local voice.';$('stopSpeech').disabled=false;};utterance.onend=()=>{$('voiceState').textContent='Finished speaking. No audio was stored.';$('stopSpeech').disabled=true;};utterance.onerror=event=>{$('voiceState').textContent=event.error==='canceled'?'Speech stopped.':'Speech playback failed; the saved text remains available.';$('stopSpeech').disabled=true;};synth.speak(utterance);}
function speakButton(text){const button=document.createElement('button');button.type='button';button.className='soft speakDraft';button.textContent='Read draft aloud';button.disabled=activeAudio()||!window.speechSynthesis;button.onclick=()=>speakDraft(text);return button;}
// Voice participation is armed by the user for this meeting, never replayed from history.
let participantPlayback=null, participantPending=false, participantPendingAutomatic=false, participantEpoch=0;
let voiceMeeting='', voiceSeenReviews=new Set(), voiceSeenJobs=new Set(), voiceSuppressedJobs=new Set();
async function refreshVoiceOutputs(){
  const select=$('voiceOutput'), previous=select.value;
  if(!navigator.mediaDevices?.enumerateDevices)return;
  try{
    const devices=(await navigator.mediaDevices.enumerateDevices()).filter(device=>device.kind==='audiooutput');
    select.replaceChildren(new Option('Default playback device',''));
    for(const device of devices)if(device.deviceId&&device.deviceId!=='default')select.add(new Option(device.label||'Audio output',device.deviceId));
    if([...select.options].some(option=>option.value===previous))select.value=previous;
  }catch{}
}
function finishVoiceRecord(playback,status){
  if(!playback?.id)return;
  api('/api/meetings/'+playback.meeting+'/voice-playback/'+playback.id+'/finish',{status}).catch(()=>{});
}
function stopParticipantVoice(status='cancelled'){
  participantEpoch++;participantPending=false;participantPendingAutomatic=false;
  const playback=participantPlayback;participantPlayback=null;
  if(playback){
    playback.audio.onended=null;playback.audio.onerror=null;playback.audio.pause();
    URL.revokeObjectURL(playback.url);finishVoiceRecord(playback,status);
  }
  if(playback)$('voiceState').textContent=status==='completed'?'TurnCite finished speaking.':'TurnCite stopped speaking.';
  updateControls();
}
function participantVoiceAllowed(item){
  return Boolean(item?.addressed_segment_id&&state&&!state.meeting.closed&&consentGranted(state.meeting,'processing_consent_confirmed')&&
    (!activeAudio()||$('voiceParticipation').checked)&&window.Audio&&Object.entries(item.input_segment_revisions||{}).every(([id,revision])=>
      (state.transcript||[]).some(line=>line.id===id&&line.revision===revision&&!line.source?.disputed)));
}
async function playParticipantReply(item,automatic=false){
  if(!participantVoiceAllowed(item))return;
  stopParticipantVoice();const epoch=participantEpoch,meeting=mid;participantPending=true;participantPendingAutomatic=automatic;
  $('voiceState').textContent='Preparing local '+(item.reply_language==='de'?'German':'English')+' voice…';updateControls();
  let playback=null;
  try{
    const response=await fetch('/api/meetings/'+meeting+'/voice-playback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({review_id:item.id})});
    if(!response.ok)throw new Error((await response.json()).error||'Local voice unavailable');
    const id=response.headers.get('X-Voice-Playback-ID');const blob=await response.blob();
    if(epoch!==participantEpoch||mid!==meeting||!participantVoiceAllowed(item)||(automatic&&!anyRecording())){
      finishVoiceRecord({id,meeting},'cancelled');return;
    }
    if(!id)throw new Error('Voice playback response was incomplete');
    const url=URL.createObjectURL(blob),audio=new window.Audio(url);
    playback={id,meeting,url,audio,automatic};participantPlayback=playback;
    const sink=$('voiceOutput').value;
    if(sink){if(!audio.setSinkId)throw new Error('This browser cannot select an output device');await audio.setSinkId(sink);}
    if(epoch!==participantEpoch||participantPlayback!==playback)return;
    audio.onended=()=>{if(participantPlayback===playback)stopParticipantVoice('completed');};
    audio.onerror=()=>{if(participantPlayback===playback){stopParticipantVoice('failed');$('voiceState').textContent='Local audio playback failed. The reply is saved.';}};
    await audio.play();
    if(epoch===participantEpoch&&participantPlayback===playback)$('voiceState').textContent='TurnCite is speaking. Capture continues; say TurnCite, stop to interrupt.';
  }catch(error){
    if(epoch===participantEpoch){stopParticipantVoice('failed');$('voiceState').textContent='Voice playback unavailable: '+friendlyError(error.message);}
  }finally{if(epoch===participantEpoch){participantPending=false;participantPendingAutomatic=false;updateControls();}}
}
function setVoiceParticipation(){
  if(!$('voiceParticipation').checked){voiceMeeting='';stopParticipantVoice();return;}
  if(!state||state.meeting.closed||!consentGranted(state.meeting,'processing_consent_confirmed')){
    $('voiceParticipation').checked=false;status('Enable meeting AI processing before voice participation.',true);return;
  }
  voiceMeeting=mid;voiceSeenReviews=new Set(state.objects.filter(x=>x.kind==='review').map(x=>x.id));
  voiceSeenJobs=new Set(state.objects.filter(x=>x.kind==='job').map(x=>x.id));voiceSuppressedJobs=new Set();
  $('voiceState').textContent='Voice enabled. Say TurnCite, Hey assistant, or Hallo Assistent and ask your question.';
  refreshVoiceOutputs();updateControls();
}
function scanParticipantVoice(){
  if(!state||!$('voiceParticipation').checked||voiceMeeting!==mid||state.meeting.closed||!consentGranted(state.meeting,'processing_consent_confirmed')){
    if(voiceMeeting){voiceMeeting='';$('voiceParticipation').checked=false;stopParticipantVoice();}return;
  }
  if(!anyRecording()){
    if(participantPlayback?.automatic||participantPendingAutomatic)stopParticipantVoice();return;
  }
  let interrupted=false;
  for(const job of state.objects.filter(x=>x.kind==='job'&&x.addressed_segment_id)){
    if(voiceSeenJobs.has(job.id))continue;voiceSeenJobs.add(job.id);
    if(job.command==='voice_interrupt'){
      for(const earlier of state.objects.filter(x=>x.kind==='job'&&x.addressed_segment_id&&x.command==='background_research'&&(!job.addressed_end_ms||!x.addressed_end_ms||x.addressed_end_ms<=job.addressed_end_ms)))voiceSuppressedJobs.add(earlier.id);
      stopParticipantVoice();interrupted=true;
    }else if(participantPlayback||participantPending){stopParticipantVoice();}
  }
  const fresh=state.objects.filter(x=>x.kind==='review'&&x.addressed_segment_id&&!voiceSeenReviews.has(x.id)&&!voiceSuppressedJobs.has(x.job_id));
  for(const review of fresh)voiceSeenReviews.add(review.id);
  if(!interrupted&&fresh.length)playParticipantReply(fresh.at(-1),true);
}
function participantVoiceButton(item){
  const button=document.createElement('button');button.type='button';button.className='soft participantVoice';
  button.textContent='Speak reply';button.dataset.reviewId=item.id;button.disabled=!participantVoiceAllowed(item);button.onclick=()=>playParticipantReply(item);return button;
}
const FRIENDLY_ERRORS={
  panel_insufficient_speech:'No role found enough speech to support a draft.',
  panel_no_grounded_drafts:'No usable draft came back. Check the model and try again.',
  captions_require_empty_meeting:'Create an empty meeting before importing captions.',
  processing_consent_required:'Enable AI processing for this meeting before sending an assistant request.',
  recording_consent_required:'Confirm recording permission before starting capture or adding transcript text.',
  automatic_ai_features_require_processing_consent:'Enable AI processing before turning on automatic suggestions.',
  automatic_prediction_requires_predictive_mode:'Choose Predictive planning before enabling automatic check-ins.',
  automatic_ai_features_require_approved_provider:'Approve at least one provider before enabling automatic suggestions.',
  model_not_qualified_for_meeting_task:'Choose a model that passed the synthetic checks for this task.',
  successful_chat_probe_required_within_24h:'Run the synthetic chat probe for this model, then retry.',
  model_identity_changed_requalification_required:'The provider changed this model’s deployment. Recheck its task qualification before using it again.',
  model_identity_visibility_lost_requalification_required:'The provider stopped identifying this model’s deployment. Recheck it before using it again.',
  hermes_managed_runtime_isolation_not_supported:'Hermes research needs a compatible isolated runtime. Copilot tasks and context export remain available.',
  hermes_runtime_metadata_invalid:'Hermes runtime information could not be read. Copilot tasks and context export remain available.',
  memory_candidate_needs_series:'Add a recurring-series label before saving a shared memory candidate.',
  series_goal_needs_series:'Add a recurring-series label before saving a recurring goal.',
  memory_candidate_needs_source_segments:'Select one or more transcript segments as the memory source.',
  memory_candidate_sources_changed:'The source transcript changed. Create a new candidate pinned to its current revision.',
  series_memory_not_available:'That memory is no longer approved for this recurring series.',
  series_memory_not_supported_for_command:'Recurring memory is available to assistant tasks, not correction, research, or local recall.',
  series_goal_not_available:'That goal is no longer approved for this recurring series.',
  series_goal_not_supported_for_command:'Recurring goals are available to assistant tasks, not correction, research, or local recall.',
  series_context_not_supported_for_command:'Recurring context is available to assistant tasks, not correction, research, or local recall.',
  duplicate_preparation_checklist_ids:'Checklist item IDs must be unique.',
  bookmark_segment_not_found:'That transcript line is no longer available.',
  transcript_changed_before_bookmark:'That transcript line changed. Refresh and bookmark its current version.'
};
function friendlyError(value){const raw=typeof value==='string'?value:JSON.stringify(value);if(FRIENDLY_ERRORS[raw])return FRIENDLY_ERRORS[raw];if(raw.startsWith('automatic_correction_budget_reached'))return 'Automatic correction reached this meeting’s 20-batch limit.';if(raw.startsWith('automatic_prediction_budget_reached'))return 'Automatic planning reached this meeting’s 12-check-in limit.';if(raw.startsWith('provider_key_missing:'))return 'Add a key for '+raw.split(':')[1]+' to the configured local key file.';return raw.replaceAll('_',' ');}
async function api(path,body,method){const res=await fetch(path,{method:method||(body===undefined?'GET':'POST'),headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});let data;try{data=await res.json();}catch{throw new Error('The local service returned an unreadable response.');}if(!res.ok)throw new Error(friendlyError(data.error||data.detail));return data;}
function needMeeting(){if(!mid)throw new Error('Create or select a meeting first.');}
function bind(id,fn){$(id).onclick=async()=>{try{await fn();}catch(e){status(e.message,true);}};}
function consentGranted(meeting,key){return Boolean(meeting)&&(meeting[key]===true||(!(key in meeting)&&meeting.consent_confirmed===true));}
function selectedProviders(){
  if(state?.meeting?.id===mid&&Array.isArray(state.meeting.allowed_providers))return [...state.meeting.allowed_providers];
  return [...(modelData.default_allowed_providers||['ollama','llamacpp'])];
}
function approvedProviders(){return state?.meeting.allowed_providers||selectedProviders();}
function defaultPersona(mode){return MODE[mode]?.persona||'facilitator';}
function updateModeUi(mode,persona,chooseDefault=false){
  const cfg=MODE[mode]||MODE.group_meeting;document.body.dataset.mode=mode;$('mode').value=mode;$('modeBadge').textContent=cfg.label;$('modeHint').textContent=cfg.hint;
  $('assistantHint').textContent=cfg.label+' · '+cfg.personas[persona]+' · outputs are reviewable drafts.';
  $('persona').replaceChildren();for(const [key,label] of Object.entries(cfg.personas))$('persona').add(new Option(label,key));
  $('persona').value=Object.hasOwn(cfg.personas,persona)?persona:cfg.persona;
  if(chooseDefault)$('command').value=cfg.command;
}
function currentModelKey(command=$('command').value){return $('model').value||modelData.routes[command]||modelData.routes.brief||'';}
function modelRecord(key){return modelData.models.find(x=>x.key===key);}
function meetingQualified(m,task=$('command').value){const b=m?.meeting_benchmark;return Boolean(b&&['qualified','partial'].includes(b.status)&&b.cases>=7&&Array.isArray(b.commands)&&b.commands.includes(task));}
function modelUsable(key,task=$('command').value){const m=modelRecord(key);return Boolean(m&&m.enabled!==false&&m.capability==='chat'&&m.status==='reported_working'&&meetingQualified(m,task)&&m.recent_chat_probe&&approvedProviders().includes(m.provider)&&modelData.keys[m.provider]!=='missing');}
function fillModelPicker(){
  const select=$('model'),previous=select.value,eligible=modelData.models.filter(m=>m.capability==='chat'&&m.status==='reported_working'&&meetingQualified(m,$('command').value)&&m.recent_chat_probe&&approvedProviders().includes(m.provider));
  const route=modelData.routes[$('command').value];select.replaceChildren(new Option(route?'Use task route · '+route:'Use configured task route',''));
  for(const m of eligible)select.add(new Option(m.key+' · '+m.provider,m.key));
  select.value=eligible.some(m=>m.key===previous)?previous:'';if(previous&&!select.value)select.value='';
  const key=currentModelKey();const item=modelRecord(key);
  if(!key)$('modelReadiness').textContent='No configured route is available for this task.';
  else if(!item)$('modelReadiness').textContent='Configured model is absent from the approved catalog.';
  else if(!approvedProviders().includes(item.provider))$('modelReadiness').textContent='This task route uses '+item.provider+'. Approve that provider before this meeting is created.';
  else if(item.status!=='reported_working')$('modelReadiness').textContent='This catalog entry is not approved for chat.';
  else if(!meetingQualified(item,$('command').value))$('modelReadiness').textContent='This model did not pass the synthetic checks for this task; choose a model benchmarked for this task.';
  else if(!item.recent_chat_probe)$('modelReadiness').textContent='Run a successful synthetic chat probe for '+key+' before using it. No meeting data is used in a probe.';
  else $('modelReadiness').textContent='Ready · '+key+' · seven-task meeting benchmark and recent synthetic probe passed.';
  updateControls();
}
function hasUnsavedDraft(){return prepEdited||['person','note','taskOwner','taskDue','source','evidenceTitle','quote','ask'].some(id=>Boolean($(id).value.trim()))||Boolean($('memorySources').selectedOptions?.length)||selectedMemoryIds.size>0||selectedSeriesGoalIds.size>0||Boolean($('result').textContent.trim())||Boolean($('partial').textContent.trim());}
function checklistTemplate(mode){return (PREP_TEMPLATES[mode]||PREP_TEMPLATES.group_meeting).map((text,index)=>({id:mode+'-'+(index+1),text,done:false}));}
function renderPreparationChecklist(){
  const root=$('prepList'),meeting=state?.meeting,locked=Boolean(meeting?.closed)||prepSaving;
  root.replaceChildren();let complete=0;
  for(const item of prepItems){if(item.done)complete++;const row=document.createElement('div');row.className='prep-item';const label=document.createElement('label');label.className='check';const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=item.done;checkbox.disabled=locked;checkbox.setAttribute('aria-label','Mark complete: '+item.text);checkbox.onchange=()=>savePreparationChecklist(prepItems.map(x=>x.id===item.id?{...x,done:checkbox.checked}:x)).catch(error=>status(error.message,true));const text=document.createElement('span');text.textContent=item.text;label.append(checkbox,text);const remove=document.createElement('button');remove.type='button';remove.className='soft';remove.textContent='Remove';remove.setAttribute('aria-label','Remove checklist item: '+item.text);remove.disabled=locked;remove.onclick=()=>savePreparationChecklist(prepItems.filter(x=>x.id!==item.id)).catch(error=>status(error.message,true));row.append(label,remove);root.append(row);}
  $('prepProgress').max=Math.max(1,prepItems.length);$('prepProgress').value=complete;$('prepCount').textContent=complete+' of '+prepItems.length+' complete';
  $('prepText').disabled=Boolean(meeting?.closed)||prepSaving;$('addPrepItem').disabled=Boolean(meeting?.closed)||prepSaving||prepItems.length>=30;
}
async function savePreparationChecklist(items){
  if(items.length>30)throw new Error('A checklist can contain up to 30 items.');
  if(new Set(items.map(x=>x.id)).size!==items.length)throw new Error(FRIENDLY_ERRORS.duplicate_preparation_checklist_ids);
  prepItems=items.map(x=>({...x}));prepEdited=true;renderPreparationChecklist();
  if(!mid){$('prepStatus').textContent='Checklist draft will be saved when you create the meeting.';return;}
  if(!state?.meeting||state.meeting.closed)throw new Error('This meeting is closed.');
  prepSaving=true;renderPreparationChecklist();$('meetings').disabled=true;$('prepStatus').textContent='Saving checklist…';
  try{const saved=await api('/api/meetings/'+mid+'/preparation',{items:prepItems},'PUT');prepItems=saved.items;state.meeting.prep_checklist=saved.items;prepEdited=false;$('prepStatus').textContent='Checklist saved with this meeting.';}
  catch(error){$('prepStatus').textContent='Checklist changes are still a local draft. '+error.message;throw error;}
  finally{prepSaving=false;$('meetings').disabled=Boolean(audioSocket||audioStarting);renderPreparationChecklist();}
}
function speechLabel(){
  if(modelData.speech_backend==='nemo')return 'Local Nemotron streaming · anonymous speakers · experimental. Check overlapping speech.';
  if(modelData.speech_backend==='local_turns')return 'Local Qwen + Nemotron · experimental · 8-second windows. Overlapping speech may be missed.';
  return 'Local WhisperLiveKit transcribes the stream. This adapter does not save audio.';
}
function clearMeetingDrafts(){for(const id of ['person','note','taskDue','source','evidenceTitle','quote','ask'])$(id).value='';$('taskOwner').value='';$('kind').value='note';$('memorySources').replaceChildren();$('memorySourceField').style.display='none';$('result').textContent='';$('partial').textContent='';$('audioState').textContent=speechLabel();$('voiceState').textContent='Choose “Read draft aloud” on a saved assistant result to hear it through a voice installed in this browser.';window.speechSynthesis?.cancel?.();audioChunksSent=0;asrMessagesReceived=0;lastAsrMessageAt=0;renderStreamHealth();submittedCorrections.clear();observedSegments.clear();selectedMemoryIds.clear();selectedSeriesGoalIds.clear();correctionNextAt=0;predictionLastAt=0;predictionLastSignature='';prepEdited=false;}
function updateControls(){
  const open=Boolean(state)&&!state.meeting.closed,meeting=state?.meeting;
  $('stop').disabled=!activeAudio();
  $('stop').textContent=stopping?'Finish waiting':'Stop recording';
  $('pauseCapture').disabled=stopping&&activeAudio()||(!capturePaused&&!anyRecording());
  $('pauseCapture').textContent=capturePaused?'Resume':'Pause';
  const canCapture=open&&consentGranted(meeting,'capture_consent_confirmed')&&!activeAudio();
  $('record').disabled=!canCapture;$('recordSystem').disabled=!canCapture;$('meetings').disabled=activeAudio();
  $('create').disabled=Boolean(state);$('title').disabled=Boolean(state);$('mode').disabled=Boolean(state);$('persona').disabled=Boolean(state);$('seriesName').disabled=Boolean(state);$('seriesExport').hidden=!Boolean(state?.meeting.series_key);
  document.querySelectorAll('.providerChoice').forEach(x=>{x.disabled=Boolean(state);});



  for(const id of ['addPerson','map','save','addEvidence'])$(id).disabled=!open;
  $('close').disabled=!open||activeAudio();$('deleteMeeting').disabled=!state||!state.meeting.closed;
  const hasEvidence=Boolean(state?.objects.some(x=>x.kind==='evidence')),command=$('command').value;
  const localOnly=['recall','research'].includes(command)||(command==='verify'&&!hasEvidence);
  const needsProcessing=!localOnly;
  const routeReady=localOnly||modelUsable(currentModelKey());
  $('run').disabled=!open||(needsProcessing&&!consentGranted(meeting,'processing_consent_confirmed'))||!routeReady;
  $('captureBadge').textContent=stopping&&activeAudio()?'Saving final words':capturePaused?'Paused':anyRecording()?'Recording':activeAudio()?'Connecting':open&&consentGranted(meeting,'capture_consent_confirmed')?'Ready to record':'Not recording';
  $('captureBadge').className=activeAudio()?'mode-pill':'pill';
  for(const button of document.querySelectorAll('.speakDraft'))button.disabled=activeAudio()||!window.speechSynthesis;
  $('stopSpeech').disabled=!Boolean(window.speechSynthesis?.speaking||participantPlayback||participantPending);
  for(const button of document.querySelectorAll('.participantVoice'))button.disabled=!participantVoiceAllowed((state?.objects||[]).find(item=>item.id===button.dataset.reviewId));
  $('voiceInterrupt').disabled=!Boolean(participantPlayback||participantPending||window.speechSynthesis?.speaking);
  renderStreamHealth();
}
async function listMeetings(){const list=await api('/api/meetings');$('meetings').replaceChildren(new Option('Choose a meeting…',''));for(const m of list)$('meetings').add(new Option(m.title+(m.closed?' (closed)':''),m.id));$('meetings').value=mid;}
function syncProviderChecks(providers){document.querySelectorAll('.providerChoice').forEach(x=>x.checked=providers.includes(x.value));}
function updateObservedSegments(){
  if(!state)return;const now=Date.now(),current=new Set();
  for(const line of state.transcript){if(!line.text)continue;const key=line.id+':'+line.revision;current.add(key);if(!observedSegments.has(key))observedSegments.set(key,now);}
  for(const key of observedSegments.keys())if(!current.has(key))observedSegments.delete(key);
}
async function selectMeeting(id){
  if(activeAudio())throw new Error('Wait for audio startup to finish or stop audio before switching meetings.');
  if(id!==mid&&mid){if(hasUnsavedDraft()&&!confirm('Discard unsaved meeting text and the current assistant result before switching?')){$('meetings').value=mid;return;}clearMeetingDrafts();}
   if(id!==mid){$('voiceParticipation').checked=false;voiceMeeting='';stopParticipantVoice();capturePaused=false;selectedMemoryIds.clear();selectedSeriesGoalIds.clear();prepMeetingId='';}mid=id;if(eventSocket){eventSocket.close();eventSocket=null;}state=null;updateControls();
   if(!mid){$('seriesName').value='';$('seriesExport').href='#';$('seriesMemories').replaceChildren();$('seriesGoals').replaceChildren();$('memorySources').replaceChildren();$('memorySourceField').style.display='none';$('export').href='#';$('records').replaceChildren();$('transcript').replaceChildren();$('people').replaceChildren();$('participant').replaceChildren();$('taskOwner').replaceChildren(new Option('Unassigned',''));$('cluster').replaceChildren();$('result').textContent='';$('partial').textContent='';syncProviderChecks(['ollama','llamacpp']);updateModeUi('group_meeting',defaultPersona('group_meeting'),true);prepMode='group_meeting';prepItems=checklistTemplate(prepMode);prepEdited=false;prepMeetingId='';$('prepStatus').textContent='Checklist items are saved with the meeting when you create it.';renderPreparationChecklist();status('No meeting selected.');fillModelPicker();updateControls();return;}
  await refresh();eventSocket=new WebSocket(wsURL('/events/'+mid));eventSocket.onmessage=()=>refresh().catch(e=>status(e.message,true));$('export').href='/api/meetings/'+mid+'/export';
}
async function refresh(){
  if(!mid)return;const requestedMeeting=mid;const nextState=await api('/api/meetings/'+requestedMeeting);if(mid!==requestedMeeting)return;state=nextState;const meeting=state.meeting;
  if(prepMeetingId!==mid||!prepEdited){prepItems=Array.isArray(meeting.prep_checklist)?meeting.prep_checklist.map(x=>({...x})):checklistTemplate(meeting.mode||'group_meeting');prepMode=meeting.mode||'group_meeting';prepMeetingId=mid;prepEdited=false;}
  renderPreparationChecklist();
  $('seriesName').value=meeting.series_label||'';$('seriesExport').href=meeting.series_key?'/api/meetings/'+mid+'/series-memory/export':'#';


  syncProviderChecks(meeting.allowed_providers||[]);updateModeUi(meeting.mode||'group_meeting',meeting.persona||defaultPersona(meeting.mode||'group_meeting'));
  status(meeting.title+' · '+(meeting.closed?'closed':'open')+' · '+MODE[meeting.mode||'group_meeting'].label+' · providers '+(meeting.allowed_providers||[]).join(', '));
  const objects=state.objects,people=objects.filter(x=>x.kind==='participant');$('people').replaceChildren();$('participant').replaceChildren();$('taskOwner').replaceChildren(new Option('Unassigned',''));
  for(const p of people){const d=document.createElement('div');d.textContent=p.name+' · '+p.role+' ('+p.attendance+')';$('people').append(d);$('participant').add(new Option(p.name,p.id));$('taskOwner').add(new Option(p.name,p.id));}
  const transcript=$('transcript'),visible=new Set(),bookmarks=new Set(objects.filter(x=>x.kind==='bookmark'&&x.status==='saved').map(x=>x.segment_id+':'+x.source_revision));$('cluster').replaceChildren();$('memorySources').replaceChildren();
  for(const t of state.transcript)if(t.text)$('memorySources').add(new Option((t.start_ms/1000).toFixed(1)+'s · '+t.speaker_name+' · '+t.text.slice(0,100),t.id));
  for(const t of state.transcript){if(!t.text)continue;visible.add(t.id);let row=transcript.querySelector('[data-segment="'+CSS.escape(t.id)+'"]');if(!row){row=document.createElement('div');row.className='line';row.dataset.segment=t.id;const content=document.createElement('div');content.className='line-text';const time=document.createElement('time');time.className='timestamp';const speaker=document.createElement('span');speaker.className='speaker';const text=document.createElement('span');text.className='transcriptText';content.append(time,document.createTextNode(' · '),speaker,document.createTextNode(': '),text);const actions=document.createElement('div');actions.className='line-actions';const bookmark=document.createElement('button');bookmark.type='button';bookmark.className='soft bookmarkMoment';actions.append(bookmark);row.append(content,actions);transcript.append(row);}
    row.querySelector('.timestamp').textContent=(t.start_ms/1000).toFixed(1)+'s';row.querySelector('.speaker').textContent=t.speaker_name;row.querySelector('.transcriptText').textContent=t.text;const bookmark=row.querySelector('.bookmarkMoment'),saved=bookmarks.has(t.id+':'+t.revision);bookmark.textContent=saved?'Bookmarked':'Bookmark';bookmark.setAttribute('aria-pressed',String(saved));bookmark.setAttribute('aria-label',(saved?'Remove bookmark for ':'Bookmark ')+t.speaker_name+' at '+(t.start_ms/1000).toFixed(1)+' seconds');bookmark.disabled=Boolean(meeting.closed);bookmark.onclick=async()=>{bookmark.disabled=true;try{await api('/api/meetings/'+mid+'/bookmarks/'+encodeURIComponent(t.id),{segment_revision:t.revision});status('Transcript moment bookmark updated.');await refresh();}catch(error){status(error.message,true);bookmark.disabled=Boolean(state?.meeting.closed);}};
    const key=t.capture_id+'|'+t.speaker_cluster;if(![...$('cluster').options].some(x=>x.value===key))$('cluster').add(new Option(t.capture_id.slice(0,6)+' / '+t.speaker_cluster,key));
  }
  for(const row of [...transcript.querySelectorAll('[data-segment]')])if(!visible.has(row.dataset.segment))row.remove();
  updateObservedSegments();
  renderRecords(objects.filter(x=>['note','action','decision','agenda','review','report','verification','memory_candidate','series_goal','correction','bookmark','evidence'].includes(x.kind)).reverse(),meeting.closed);
   renderSeriesMemories(state.series_memories||[],meeting);renderSeriesGoals(state.series_goals||[],meeting);
  if(!meeting.closed){$('command').value=MODE[meeting.mode||'group_meeting'].command;}
  fillModelPicker();updateControls();scanParticipantVoice();
}
function renderRecords(objects,closed){
  const root=$('records');root.replaceChildren();if(!objects.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='Nothing has been recorded yet.';root.append(empty);return;}
  for(const item of objects){
    const card=document.createElement('article');card.className='artifact';
    if(item.kind==='correction'){
      const head=document.createElement('h3');head.textContent='Transcript correction · '+(item.status||'draft')+(item.confidence!==undefined?' · model estimate '+Math.round(item.confidence*100)+'% (not calibrated)':' · owner edit');card.append(head);
      const compare=document.createElement('div');compare.className='compare';for(const [label,value] of [['Original transcript',item.source_text],['Suggested wording',item.corrected_text]]){const box=document.createElement('div'),title=document.createElement('strong'),body=document.createElement('span');title.textContent=label;body.textContent=value;box.append(title,body);compare.append(box);}card.append(compare);
      const current=state.transcript.find(x=>x.id===item.segment_id);const meta=document.createElement('small');meta.textContent='Source segment '+item.segment_id+' · revision '+item.source_revision+(item.note?' · '+item.note:'')+(!current||current.revision!==item.source_revision?' · source has since changed; this suggestion is historical':'');card.append(meta);
      card.append(speakButton(item.corrected_text));
      if(!closed&&item.status==='draft'&&current?.revision===item.source_revision){const actions=document.createElement('div');actions.className='artifact-actions';for(const decision of ['approved','rejected']){const button=document.createElement('button');button.textContent=decision==='approved'?'Accept correction':'Reject';button.onclick=async()=>{try{await api('/api/meetings/'+mid+'/artifacts/'+item.id+'/review',{status:decision,review_note:decision==='approved'?'Owner accepted as a separate corrected-text layer.':'Owner rejected correction suggestion.'});await refresh();}catch(e){status(e.message,true);}};actions.append(button);}card.append(actions);}
      root.append(card);continue;
    }
    const title=document.createElement('h3');title.textContent=item.kind.replaceAll('_',' ')+' · '+(item.status||'recorded');card.append(title);const body=document.createElement('p');body.textContent=item.kind==='bookmark'?(item.source_text||'Transcript moment'):item.body||JSON.stringify(item);card.append(body);
    if(item.kind==='bookmark'){const current=state.transcript.find(x=>x.id===item.segment_id),meta=document.createElement('small');meta.textContent='Transcript segment '+item.segment_id+' · revision '+item.source_revision+' · '+((item.start_ms||0)/1000).toFixed(1)+'s · '+(item.speaker_name||'Unknown speaker')+(!current||current.revision!==item.source_revision?' · saved source is an earlier transcript revision':'');card.append(meta);if(!closed&&item.status==='saved'){const remove=document.createElement('button');remove.className='soft';remove.textContent='Remove bookmark';remove.onclick=async()=>{remove.disabled=true;try{await api('/api/meetings/'+mid+'/bookmarks/'+encodeURIComponent(item.segment_id),{segment_revision:item.source_revision});await refresh();}catch(error){status(error.message,true);remove.disabled=false;}};card.append(remove);}}
     if(item.kind==='memory_candidate'){const source=document.createElement('small');source.textContent='Series '+(state.meeting.series_label||'not set')+' · pinned transcript segments: '+(item.source_segment_ids||[]).join(', ');card.append(source);}
     if(item.kind==='series_goal'){const source=document.createElement('small');source.textContent='Owner-authored recurring goal · '+(item.series_shared?'shared with series '+(state.meeting.series_label||''):'not shared until approved');card.append(source);}
    if(item.mode||item.persona){const provenance=document.createElement('small');provenance.textContent=[item.mode&&MODE[item.mode]?.label,item.persona&&'Persona: '+item.persona,item.model_key&&'Model: '+item.model_key].filter(Boolean).join(' · ');card.append(provenance);}
    if(item.model_key&&typeof item.body==='string'&&item.body.trim())card.append(speakButton(item.body));
    if(item.owner_participant_id){const owner=state.objects.find(x=>x.id===item.owner_participant_id);const meta=document.createElement('small');meta.textContent='Owner: '+(owner?.name||'Unknown')+(item.due_date?' · Due: '+item.due_date:'');card.append(meta);}
     const canEdit=!closed&&!['approved','rejected'].includes(item.status)&&['note','action','decision','agenda','review','memory_candidate','series_goal'].includes(item.kind);
    if(canEdit){const edit=document.createElement('button');edit.textContent='Edit record';edit.onclick=async()=>{const next=prompt('Edit this '+item.kind,item.body||'');if(next===null||!next.trim())return;await api('/api/meetings/'+mid+'/artifacts/'+item.id,{body:next.trim(),owner_participant_id:item.owner_participant_id||null,due_date:item.due_date||null});await refresh();};card.append(edit);}
     if(!closed&&['action','memory_candidate','series_goal','report','verification','review','agenda'].includes(item.kind)&&!['approved','rejected'].includes(item.status)){const actions=document.createElement('div');actions.className='artifact-actions';for(const decision of ['approved','rejected']){const button=document.createElement('button');button.textContent=decision==='approved'?'Approve draft':'Reject draft';button.onclick=async()=>{const note=prompt('Optional review note','')||'';await api('/api/meetings/'+mid+'/artifacts/'+item.id+'/review',{status:decision,review_note:note});await refresh();};actions.append(button);}card.append(actions);}
     if(['memory_candidate','series_goal'].includes(item.kind)&&item.status==='approved'){const withdraw=document.createElement('button');withdraw.className='soft';withdraw.textContent='Withdraw from this series';withdraw.onclick=async()=>{if(!confirm('Stop sharing this context with future meetings in the series?'))return;await api('/api/meetings/'+mid+'/artifacts/'+item.id+'/review',{status:'withdrawn',review_note:'Owner withdrew this series context.'});await refresh();};card.append(withdraw);}
    const reviewed=item.reviewed_at?document.createElement('small'):null;if(reviewed){reviewed.textContent='Reviewed '+new Date(item.reviewed_at*1000).toLocaleString()+(item.review_note?' · '+item.review_note:'');card.append(reviewed);}root.append(card);
  }
}
function renderSeriesMemories(items,meeting){
  const root=$('seriesMemories');root.replaceChildren();const ids=new Set(items.map(x=>x.id));for(const id of selectedMemoryIds)if(!ids.has(id))selectedMemoryIds.delete(id);
  if(!meeting.series_key){const empty=document.createElement('p');empty.className='empty';empty.textContent='No recurring series is set for this meeting.';root.append(empty);return;}
  if(!items.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='No current, approved memories are shared with “'+meeting.series_label+'”.';root.append(empty);return;}
  const disabled=meeting.closed||!consentGranted(meeting,'processing_consent_confirmed')||['correct','research','recall'].includes($('command').value);
  for(const item of items){const card=document.createElement('article');card.className='artifact';const label=document.createElement('label');label.className='check';const box=document.createElement('input');box.type='checkbox';box.name='memory_ids[]';box.checked=selectedMemoryIds.has(item.id);box.disabled=disabled;box.onchange=()=>{if(box.checked)selectedMemoryIds.add(item.id);else selectedMemoryIds.delete(item.id);};const text=document.createElement('span'),title=document.createElement('strong'),body=document.createElement('em');title.textContent='Include · '+item.source_meeting_title;body.textContent=item.body;text.append(title,body);label.append(box,text);card.append(label);const meta=document.createElement('small');meta.textContent='Owner-approved · transcript sources '+item.source_segment_ids.join(', ');card.append(meta);root.append(card);}
}
function renderSeriesGoals(items,meeting){
  const root=$('seriesGoals');root.replaceChildren();const ids=new Set(items.map(x=>x.id));for(const id of selectedSeriesGoalIds)if(!ids.has(id))selectedSeriesGoalIds.delete(id);
  if(!meeting.series_key){const empty=document.createElement('p');empty.className='empty';empty.textContent='No recurring series is set for this meeting.';root.append(empty);return;}
  if(!items.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='No current, approved goals are shared with “'+meeting.series_label+'”. Add a recurring series goal in the source meeting and approve it.';root.append(empty);return;}
  const disabled=meeting.closed||!consentGranted(meeting,'processing_consent_confirmed')||['correct','research','recall'].includes($('command').value);
  for(const item of items){const card=document.createElement('article');card.className='artifact';const label=document.createElement('label');label.className='check';const box=document.createElement('input');box.type='checkbox';box.name='series_goal_ids[]';box.checked=selectedSeriesGoalIds.has(item.id);box.disabled=disabled;box.onchange=()=>{if(box.checked)selectedSeriesGoalIds.add(item.id);else selectedSeriesGoalIds.delete(item.id);};const text=document.createElement('span'),title=document.createElement('strong'),body=document.createElement('em');title.textContent='Include goal · '+item.source_meeting_title;body.textContent=item.body;text.append(title,body);label.append(box,text);card.append(label);const meta=document.createElement('small');meta.textContent='Owner-approved · shared in '+(item.source_series_label||meeting.series_label);card.append(meta);root.append(card);}
}
async function scanAutomation(){
  if(!state||state.meeting.closed||!consentGranted(state.meeting,'processing_consent_confirmed'))return;
  const now=Date.now(),policy=state.behavior_profile||{};
  if(state.meeting.mode==='predictive'&&state.meeting.auto_predict&&!predictionBusy&&now-predictionLastAt>=(policy.prediction_interval_ms||90000)&&modelUsable(modelData.routes.review||modelData.routes.brief,'review')){
    const stable=state.transcript.filter(x=>x.text&&now-(observedSegments.get(x.id+':'+x.revision)||now)>=(policy.prediction_settle_ms||12000)).slice(-12);
    const signature=stable.map(x=>x.id+':'+x.revision).join('|');
    if(stable.length&&signature!==predictionLastSignature){predictionBusy=true;try{const result=await api('/api/meetings/'+mid+'/commands',{command:'review',text:'Bounded live check-in: identify new implications, risks, dependencies, and one or two useful questions. Label observations and predictions separately.',model_key:modelData.routes.review||modelData.routes.brief,automatic:true,signature,segment_ids:stable.map(x=>x.id),segment_revisions:Object.fromEntries(stable.map(x=>[x.id,x.revision]))});if(result.status==='queued'||result.status==='already_reviewed'){predictionLastAt=now;predictionLastSignature=signature;}}catch(e){if(e.message.includes('automatic_prediction_budget_reached')){$('modelReadiness').textContent='Automatic predictions paused: this meeting reached its 12-check-in limit.';predictionLastSignature=signature;}else if(!e.message.includes('job_queue_full')&&!e.message.includes('transcript_changed'))console.warn('Automatic prediction was not queued:',e.message);}finally{predictionBusy=false;}}
  }
}
bind('create',async()=>{
  const providers=selectedProviders(),processing=$('meetingAssistance').checked,autoCorrect=false,autoPredict=processing&&($('mode').value==='predictive');
  if(processing&&!providers.length)throw new Error('Choose at least one model provider or turn off AI-processing permission.');

  const payload={title:$('title').value.trim(),series_label:$('seriesName').value.trim()||null,mode:$('mode').value,persona:$('persona').value,prep_checklist:[],auto_correct_transcript:autoCorrect,auto_predict:autoPredict,capture_consent_confirmed:true,processing_consent_confirmed:processing,allowed_providers:providers,allow_billed:false};
  const m=await api('/api/meetings',payload);await selectMeeting(m.id);await listMeetings();
});
$('meetings').onchange=()=>selectMeeting($('meetings').value).catch(e=>{$('meetings').value=mid;status(e.message,true);});
$('mode').onchange=()=>{const next=$('mode').value,previous=prepMode;if(!state&&prepEdited&&!confirm('Replace your edited preparation checklist with the template for this meeting purpose?')){$('mode').value=previous;updateModeUi(previous,defaultPersona(previous),true);return;}updateModeUi(next,defaultPersona(next),true);if(!state){prepMode=next;prepItems=checklistTemplate(next);prepEdited=false;$('prepStatus').textContent='Checklist items are saved with the meeting when you create it.';renderPreparationChecklist();}fillModelPicker();updateControls();};
$('persona').onchange=()=>updateModeUi($('mode').value,$('persona').value);
 $('command').onchange=()=>{fillModelPicker();updateControls();if(state){renderSeriesMemories(state.series_memories||[],state.meeting);renderSeriesGoals(state.series_goals||[],state.meeting);}};$('model').onchange=updateControls;
document.querySelectorAll('.providerChoice').forEach(x=>x.onchange=fillModelPicker);
$('addPrepItem').onclick=async()=>{try{const text=$('prepText').value.trim();if(!text)throw new Error('Enter a checklist item first.');if(prepItems.length>=30)throw new Error('A checklist can contain up to 30 items.');const id=crypto.randomUUID();await savePreparationChecklist([...prepItems,{id,text,done:false}]);$('prepText').value='';}catch(error){status(error.message,true);}};
$('prepText').onkeydown=event=>{if(event.key==='Enter'&&!$('addPrepItem').disabled){event.preventDefault();$('addPrepItem').click();}};
bind('addPerson',async()=>{needMeeting();await api('/api/meetings/'+mid+'/participants',{name:$('person').value.trim(),role:$('role').value,attendance:'present'});$('person').value='';await refresh();});
bind('map',async()=>{needMeeting();if(!$('cluster').value||!$('participant').value)throw new Error('Select both a speaker cluster and a person first.');const [capture_id,speaker_cluster]=$('cluster').value.split('|');await api('/api/meetings/'+mid+'/speakers',{capture_id,speaker_cluster,participant_id:$('participant').value,confirmed:true});await refresh();});
bind('save',async()=>{needMeeting();const kind=$('kind').value,payload={kind,body:$('note').value.trim(),owner_participant_id:kind==='action'?($('taskOwner').value||null):null,due_date:kind==='action'?($('taskDue').value||null):null};if(kind==='memory_candidate')payload.source_segment_ids=[...$('memorySources').selectedOptions].map(x=>x.value);await api('/api/meetings/'+mid+'/artifacts',payload);$('note').value='';$('taskOwner').value='';$('taskDue').value='';$('memorySources').selectedIndex=-1;await refresh();});
bind('addEvidence',async()=>{needMeeting();await api('/api/meetings/'+mid+'/evidence',{source:$('source').value.trim(),title:$('evidenceTitle').value.trim(),quote:$('quote').value.trim()});$('source').value='';$('evidenceTitle').value='';$('quote').value='';await refresh();});
bind('run',async()=>{needMeeting();const command=$('command').value,payload={command,text:$('ask').value,extract_events:command==='review'};if($('model').value)payload.model_key=$('model').value;if(!['correct','research','recall'].includes(command)){payload.memory_ids=[...selectedMemoryIds];payload.series_goal_ids=[...selectedSeriesGoalIds];}const reply=await api('/api/meetings/'+mid+'/commands',payload);$('result').textContent=reply.matches?reply.matches.map(x=>x.text).join('\n\n')||'No matching meeting records.':reply.body||reply.message||(reply.status==='queued'?'Task queued. The draft will appear in meeting activity.':reply.status==='awaiting_owner'?'Context package prepared. Use Export context for another agent to download.':'Request saved.');await refresh();});
bind('close',async()=>{needMeeting();window.speechSynthesis?.cancel?.();await api('/api/meetings/'+mid+'/close',{});await refresh();await listMeetings();});
bind('deleteMeeting',async()=>{needMeeting();if(!state?.meeting.closed)throw new Error('Close the meeting before deleting it.');if(!confirm('Permanently delete this meeting, its transcript and related local research capsules? This cannot be undone.'))return;const result=await api('/api/meetings/'+mid,undefined,'DELETE');clearMeetingDrafts();mid='';state=null;prepMeetingId='';prepMode='group_meeting';prepItems=checklistTemplate(prepMode);updateModeUi(prepMode,defaultPersona(prepMode),true);renderPreparationChecklist();$('prepStatus').textContent='Checklist items are saved with the meeting when you create it.';$('seriesName').value='';$('seriesMemories').replaceChildren();$('seriesGoals').replaceChildren();if(eventSocket){eventSocket.close();eventSocket=null;}await listMeetings();$('records').replaceChildren();$('transcript').replaceChildren();$('people').replaceChildren();$('participant').replaceChildren();$('taskOwner').replaceChildren(new Option('Unassigned',''));$('cluster').replaceChildren();$('export').href='#';status(result.wal_truncated?'Meeting deleted. No meeting selected.':'Meeting deleted, but the SQLite write-ahead log could not be truncated; close other local readers and check the private database state.');updateControls();});
function stopInputTracks(){const inputs=streams;streams=[];for(const s of inputs)for(const t of s.getTracks())t.stop();}
function releaseMedia(){stopInputTracks();if(audioContext){audioContext.close();audioContext=null;}recorder=null;systemRecorder=null;$('stop').disabled=true;updateControls();}
let nativeStarting=false;
function nativeCaptureJob(){return (state?.objects||[]).filter(x=>x.kind==='job'&&x.command==='native_capture').at(-1);}
function nativeCaptureActive(){return nativeStarting||['queued','running','stopping'].includes(nativeCaptureJob()?.status);}
function activeAudio(){return Boolean(audioSocket||systemSocket||audioStarting||nativeCaptureActive());}
function anyRecording(){return Boolean(recorder?.state==='recording'||systemRecorder?.state==='recording'||nativeCaptureJob()?.status==='running');}
function microphoneConstraints(){
  const deviceId=$('companionMic')?.value;
  return {echoCancellation:true,noiseSuppression:true,...(deviceId?{deviceId:{exact:deviceId}}:{})};
}
async function startAudio(withSystem,withMic=true){if(!withSystem&&!withMic)throw new Error("Select at least one audio source.");needMeeting();if(state.meeting.closed)throw new Error('This meeting is closed.');if(!consentGranted(state.meeting,'capture_consent_confirmed'))throw new Error('Capture permission was not confirmed for this meeting.');if(audioSocket||systemSocket||audioStarting)throw new Error('Audio is already starting or active.');if(!window.MediaRecorder)throw new Error('MediaRecorder is unavailable in this browser.');window.speechSynthesis?.cancel?.();audioChunksSent=0;asrMessagesReceived=0;lastAsrMessageAt=0;renderStreamHealth();const attempt=++captureAttempt;lastCaptureWithSystem=withSystem;lastCaptureWithMic=withMic;capturePaused=false;audioStarting=true;updateControls();$('audioState').textContent=withSystem?'Choose a tab/window and enable audio sharing.':'Waiting for microphone permission.';$('audioState').className='hint recording-state';stopping=false;
try{
const formats=['audio/webm;codecs=opus','audio/webm'];
if(modelData.speech_backend!=='local_turns')formats.push('audio/mp4');
const mime=formats.find(x=>MediaRecorder.isTypeSupported(x));if(!mime)throw new Error('No supported encoded audio format. Use Chrome or Edge.');
  let shared=null;
  if(withSystem){if(!navigator.mediaDevices.getDisplayMedia)throw new Error('Screen sharing is unavailable in this browser.');const displayRequest=navigator.mediaDevices.getDisplayMedia({audio:true,video:true,systemAudio:"include",windowAudio:"system"});shared=await displayRequest;if(attempt!==captureAttempt){shared.getTracks().forEach(t=>t.stop());return;}streams.push(shared);if(!shared.getAudioTracks().length)throw new Error('No shared audio track. Select a supported tab/window and enable audio sharing.');$('audioState').textContent=withMic?'Waiting for microphone permission.':'Connecting shared audio.';}
  let mic=null;if(withMic){mic=await navigator.mediaDevices.getUserMedia({audio:microphoneConstraints(),video:false});if(attempt!==captureAttempt){mic.getTracks().forEach(t=>t.stop());streams.splice(0);return;}streams.push(mic);}
  // Source-separated capture: one independent ASR lane per input. Media streams are never mixed.
  let incomplete=false;
  const lane=async(source,kind)=>{
    const sock=new WebSocket(wsURL('/asr/'+mid+'?source='+kind));sock.binaryType='arraybuffer';const socket=sock;
    let sendChain=Promise.resolve(),laneRecorder=null,laneEnding=false,flushed=false;
    const releaseSource=()=>{if(!streams.includes(source))return;streams=streams.filter(s=>s!==source);source.getTracks().forEach(t=>t.stop());};
    const endLane=()=>{if(laneEnding)return;laneEnding=true;if(laneRecorder&&laneRecorder.state!=='inactive')laneRecorder.stop();else socket.close();releaseSource();};
    for(const track of source.getTracks())track.addEventListener?.('ended',()=>{if(attempt===captureAttempt&&!stopping){endLane();$('audioState').textContent=(kind==='system'?'Shared audio':'Microphone')+' ended. Saving its final words; the other source continues if connected.';}},{once:true});
    socket.onmessage=async event=>{const data=JSON.parse(event.data);if(data.type!=='config'&&data.type!=='ready_to_stop'){asrMessagesReceived++;lastAsrMessageAt=perfNow();renderStreamHealth();}
      if(data.type==='config'){if(stopping||laneEnding){socket.close();return;}if(laneRecorder)return;if(data.useAudioWorklet){status('WLK expects PCM. Restart WLK without --pcm-input for this console.',true);socket.close();return;}
        // The display picker requires video. Never give its frames to speech capture.
        const input=kind==='system'?new MediaStream(source.getAudioTracks()):source;
        const rec=new MediaRecorder(input,{mimeType:mime});laneRecorder=rec;if(kind==='system')systemRecorder=rec;else recorder=rec;
        rec.ondataavailable=e=>{if(e.data.size){sendChain=sendChain.then(async()=>{const buf=await e.data.arrayBuffer();if(socket.readyState===WebSocket.OPEN){if(socket.bufferedAmount>8*1024*1024)throw new Error('Audio upload stalled; stop and inspect the ASR service.');socket.send(buf);audioChunksSent++;renderStreamHealth();}}).catch(err=>{status(err.message,true);socket.close();});}};
        rec.onstop=()=>{sendChain=sendChain.then(()=>{if(socket.readyState===WebSocket.OPEN)socket.send(new ArrayBuffer(0));});};
        rec.onerror=()=>{incomplete=true;status((kind==='system'?'Shared audio':'Microphone')+' recorder failed; previous transcript retained.',true);endLane();};
        rec.start(250);
        $('record').disabled=true;$('recordSystem').disabled=true;updateControls();
      }
      if(data.buffer_transcription!==undefined)$('partial').textContent=data.buffer_transcription;
      if(data.type==='ready_to_stop'){flushed=true;socket.close();}
      if(data.type==='error'||data.status==='error'){status(data.error||'ASR error',true);socket.close();}};
    socket.onerror=()=>status('Audio connection failed. Check the local speech service.',true);
    socket.onclose=()=>{incomplete=incomplete||!flushed;endLane();if(kind==='system'){systemSocket=null;systemRecorder=null;}else {audioSocket=null;recorder=null;}
      if(!audioSocket&&!systemSocket){releaseMedia();$('audioState').textContent=incomplete?'Audio stopped. Final words are unconfirmed; check capture completion in the meeting record.':capturePaused?'Paused. Final words saved. Resume continues this meeting.':'Stopped: final transcript flushed.';$('audioState').className='hint recording-state';refresh().catch(()=>{});}
      else {$('audioState').textContent=stopping?'Capture stopped. Saving remaining final words…':(audioSocket?'Microphone':'Shared audio')+' recording continues. '+(kind==='system'?'Shared audio':'Microphone')+(flushed?' ended and flushed.':' disconnected; its final words are unconfirmed.');$('audioState').className='hint recording-state'+(stopping?'':' recording');updateControls();}};
    if(kind==='system')systemSocket=socket;else {audioSocket=socket;}
    return socket;
  };
  if(withMic)await lane(mic,'microphone');
  if(withSystem){await lane(shared,'system');}
  $('audioState').textContent=(withMic&&withSystem?'Microphone + shared audio':withSystem?'Shared audio':'Microphone')+' connected. Audio is sent to the local speech service.';$('audioState').className='hint recording-state recording';$('stop').disabled=false;updateControls();
}catch(e){if(attempt!==captureAttempt)return;$('audioState').textContent='Capture did not start.';if(audioSocket){audioSocket.close();audioSocket=null;}if(systemSocket){systemSocket.close();systemSocket=null;}releaseMedia();throw e;}finally{if(attempt===captureAttempt){audioStarting=false;updateControls();}}}
bind('stopSpeech',()=>{window.speechSynthesis?.cancel?.();stopParticipantVoice();$('voiceState').textContent='Speech stopped.';$('stopSpeech').disabled=true;});
$('voiceParticipation').onchange=setVoiceParticipation;
$('voiceInterrupt').onclick=()=>$('stopSpeech').onclick();
bind('record',()=>startAudio(false));bind('recordSystem',()=>startAudio(true));
function stopAudio(pause=false){
  capturePaused=pause;
  if(stopping&&(audioSocket||systemSocket)){status('Stopped waiting. Final words are unconfirmed; previously saved transcript is retained.',true);if(audioSocket)audioSocket.close();if(systemSocket)systemSocket.close();return;}
  stopping=true;++captureAttempt;audioStarting=false;
  const anyActive=Boolean(audioSocket||systemSocket);
  if(recorder&&recorder.state!=='inactive')recorder.stop();else if(audioSocket)audioSocket.close();
  if(systemRecorder&&systemRecorder.state!=='inactive')systemRecorder.stop();else if(systemSocket)systemSocket.close();
  stopInputTracks();
  $('audioState').textContent=anyActive?'Capture stopped. Saving final words…':'Capture cancelled.';
  updateControls();
  const stoppedAttempt=captureAttempt;
  setTimeout(()=>{if(stopping&&captureAttempt===stoppedAttempt&&(audioSocket||systemSocket))status('Final words are still processing. “Finish waiting” disconnects without claiming a complete transcript.',true);},20000);
}
bind('stop',()=>stopAudio(false));
bind('pauseCapture',()=>capturePaused&&!audioSocket?startAudio(lastCaptureWithSystem,lastCaptureWithMic):stopAudio(true));

(async()=>{
  populateSpeechVoices();window.speechSynthesis?.addEventListener?.('voiceschanged',populateSpeechVoices);
  updateModeUi('group_meeting',defaultPersona('group_meeting'),true);prepMode='group_meeting';prepItems=checklistTemplate(prepMode);renderPreparationChecklist();$('kind').dispatchEvent(new Event('change'));
  await listMeetings();modelData=await api('/api/models');fillModelPicker();
  if(!activeAudio())$('audioState').textContent=speechLabel();

})().catch(e=>status(e.message,true));
if(automationTimer)clearInterval(automationTimer);automationTimer=setInterval(()=>scanAutomation().catch(e=>console.warn('Meeting suggestions paused:',e.message)),2000);
setInterval(renderStreamHealth,1000);
fillModelPicker();updateControls();
if(typeof window.addEventListener==='function')window.addEventListener('beforeunload',event=>{if(!hasUnsavedDraft())return;event.preventDefault();event.returnValue='';});
