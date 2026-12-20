'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test}=require('node:test');
const vm=require('node:vm');

test('voice reply plays with microphone and shared capture still active, and spoken stop interrupts playback',async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../static/app.js'),'utf8');
  const voice=source.slice(source.indexOf('// Voice participation is armed'),source.indexOf('const FRIENDLY_ERRORS='));
  const input={voiceParticipation:{checked:true},voiceOutput:{value:''},voiceState:{},stopSpeech:{}};
  const finished=[],audios=[];let reads=0;
  const review={id:'review1',kind:'review',addressed_segment_id:'turn1',input_segment_revisions:{turn1:1},reply_language:'de'};
  const state={meeting:{closed:false,processing_consent_confirmed:true},objects:[],transcript:[{id:'turn1',revision:1,source:{}}]};
  const box={state,mid:'meeting1',$:id=>input[id],consentGranted:(m,k)=>m[k],activeAudio:()=>true,anyRecording:()=>true,
    navigator:{mediaDevices:{}},updateControls(){},status(){},friendlyError:x=>x,
    window:{Audio:class {constructor(url){this.url=url;audios.push(this);}async play(){this.played=true;}pause(){this.paused=true;}}},
    URL:{createObjectURL:()=> 'blob:voice',revokeObjectURL(){}},
    fetch:async()=>{reads++;return {ok:true,headers:{get:()=> 'playback1'},blob:async()=>({})}},
    api:async(path,body)=>{finished.push({path,body});return {};}};
  vm.createContext(box);vm.runInContext(voice,box);
  vm.runInContext('setVoiceParticipation()',box);
  state.objects.push(review);vm.runInContext('scanParticipantVoice()',box);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);assert.equal(audios[0].played,true);
  vm.runInContext('scanParticipantVoice()',box);await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,1);
  state.objects.push({id:'stop-job',kind:'job',command:'voice_interrupt',addressed_segment_id:'turn2'});
  vm.runInContext('scanParticipantVoice()',box);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(audios[0].paused,true);assert.equal(finished[0].body.status,'cancelled');
});
