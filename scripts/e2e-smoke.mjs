#!/usr/bin/env node
import {verifyCo} from './co-organizers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';

const storagePrefix = process.env.VITE_BETA === 'true' ? 'beta:' : '';
const artifacts = process.env.E2E_ARTIFACT_DIR ?? join(tmpdir(), 'badminton-e2e');
await mkdir(artifacts, { recursive: true });
// An available strict port prevents attaching to another checkout's server.
const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const baseUrl = `http://127.0.0.1:${port}/badminton-planner/`;
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: process.cwd(),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverOutput = '';
let serverError;
server.on('error', error => { serverError = error; });
for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-8000); });

async function waitForServer() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (serverError) throw serverError;
    assert.equal(server.exitCode, null, `Vite exited early:\n${serverOutput}`);
    try {
      const response = await fetch(baseUrl, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Vite readiness timed out after 10s:\n${serverOutput}`);
}

async function assertLayout(page, step) {
  const problems = await page.evaluate(() => {
    const issues = [];
    if (document.documentElement.scrollWidth > innerWidth) issues.push('horizontal page overflow');
    const board = document.querySelector('[aria-label="Live session board"]');
    if (!board) return ['Live board is missing'];
    const items = [];
    const visible = element => element.checkVisibility({ checkVisibilityCSS: true }) &&
      !Array.from(board.querySelectorAll('details:not([open])')).some(details => details.contains(element) && !details.querySelector('summary')?.contains(element));
    const walker = document.createTreeWalker(board, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent.trim() || !visible(node.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width && rect.height) items.push({ element: node.parentElement, rect, label: node.textContent.trim() });
      }
    }
    for (const element of board.querySelectorAll('button')) {
      const rect = element.getBoundingClientRect();
      if (rect.width && rect.height && visible(element)) items.push({ element, rect, label: `button ${element.textContent.trim()}` });
    }
    for (const { element, rect, label } of items) {
      const scroller = element.closest('.court-board-scroll');
      if (!scroller && (rect.left < -1 || rect.right > innerWidth + 1)) issues.push(`${label} outside viewport`);
      // Text fragments allow wrapped player names, but not text escaping its container.
      for (let parent = element; parent && parent !== document.body; parent = parent.parentElement) {
        const bounds = parent.getBoundingClientRect();
        const style = getComputedStyle(parent);
        const left = parent === scroller ? bounds.left - scroller.scrollLeft : bounds.left;
        const right = parent === scroller ? left + scroller.scrollWidth : bounds.right;
        if (rect.left < left - 1 || rect.right > right + 1) issues.push(`${label} escapes ${parent.tagName}`);
        if (['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowY) && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)) issues.push(`${label} vertically clipped`);
        if (parent === scroller) break;
      }
    }
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.element.contains(b.element) || b.element.contains(a.element)) continue;
      const x = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const y = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (x > 1 && y > 1) issues.push(`${a.label} overlaps ${b.label}`);
    }
    return [...new Set(issues)];
  });
  assert.deepEqual(problems, [], `clipping/overlap at ${step}`);
}

async function stableCourtText(locator) { return (await locator.textContent()).replace(/Elapsed (?:—|\d+(?::\d{2}){1,2})/g,'Elapsed'); }

async function verifyBlockedQueue(newContext) {
  for (const width of [390, 1280]) {
    stage = `blocked queue preview at ${width}px`;
    const context = await newContext(width);
    await context.addInitScript(prefix => {
      // Anonymized court positions from the five-game skip. Only the last
      // game in slot 7 can start after physical court 3 finishes.
      const rounds = [[[15,18,20,14],[1,5,19,21],[3,8,10,7]], [[2,9,11,6]], [[14,12,19,3]],
        [[5,18,1,20]], [[15,7,0,4]], [[9,12,21,6],[4,8,11,0],[10,15,2,7]], [[5,8,1,3],[21,14,12,11],[20,18,2,10]]];
      const players = Array.from({length:23}, (_,i) => ({id:'q'+i, name:'Player '+i, gender:[1,5,6,9,12,13,16,17,19,21].includes(i)?'F':'M',
        level:3, availFrom:0, availTo:6, quarantined:[13,16,17,22].includes(i)}));
      const schedule = rounds.map((games,i) => ({slot:i+1, courts:games.map(([a,b,c,d],j) =>
        ({court:j+1,teamA:[players[a],players[b]],teamB:[players[c],players[d]]})),
        sitting:players.filter((p,k)=>!p.quarantined&&!games.flat().includes(k)),playerState:[],repeatedCourts:[]}));
      const ref = (slot,court,displayCourt) => ({slot,court,displayCourt,players:rounds[slot-1][court].map(i=>players[i].name)});
      const values = {players,result:{planId:'queue',schedule,gamesPlayed:players.map(()=>0)},numCourts:3,
        totalMinutes:105,gameMinutes:15,staggerMode:'custom','active-tab':'live','player-level-scale':5,
        scores:{s6c0:{a:'1',b:'',applied:false}},
        'live-games':[ref(3,0,1),ref(4,0,2),ref(5,0,0)],'completed-games':[ref(1,0,0),ref(1,1,1),ref(1,2,2),ref(2,0,0)]};
      for(const [k,v] of Object.entries(values)) localStorage.setItem(prefix+'bp-'+k, JSON.stringify(v));
      if(prefix)localStorage.setItem(prefix+'bp-storage-seeded','1');
      Object.defineProperty(window,'ADMIN_PIN',{configurable:true,get:()=>null,set:()=>{}});
    },storagePrefix);
    const page = await context.newPage();
    activePage = page;
    page.setDefaultTimeout(5000);
    await page.goto(baseUrl,{waitUntil:'domcontentloaded'});
    const read = key => page.evaluate(([prefix,k])=>JSON.parse(localStorage.getItem(prefix+'bp-'+k)),[storagePrefix,key]);
    const button = name => page.getByRole('button',{name,exact:true});
    const court = page.getByRole('region',{name:'Court 3',exact:true});
    await court.getByText('Finish game',{exact:true}).click();
    const before = await read('result');
    await expect(page.getByText(/skips 5 blocked games/)).toBeVisible();
    await expect(button('Reshuffle next games')).toContainText('Recommended');
    await page.screenshot({path:join(artifacts,`blocked-${width}.png`)});
    await button('Reshuffle next games').click();
    await expect(button('Apply and start on Court 3')).toBeVisible();
    await expect(page.getByText(/Previously ·/)).toHaveCount(3);
    await expect(page.getByText(/^Still playing ·/)).toHaveText(/^Still playing · Player [0-9]+$/);
    await page.screenshot({path:join(artifacts,`preview-${width}.png`)});
    assert.deepEqual(await read('result'),before);
    const original = await read('live-games');
    await button('Apply and start on Court 3').click();
    await expect.poll(async()=> (await read('completed-games')).length).toBe(5);
    const live = await read('live-games');
    assert.equal(new Set(live.flatMap(g=>g.players)).size,12);
    assert.equal(live.find(g=>g.displayCourt===2).slot,6);
    for(const g of original.filter(g=>g.displayCourt!==2)) assert.deepEqual(live.find(h=>h.displayCourt===g.displayCourt),g);
    assert.deepEqual((await read('result')).schedule[6].courts,before.schedule[6].courts);
    await context.close();
    console.log('PASS: '+stage);
  }
}

async function verifyMixedSlotCourtRecovery(newContext) {
  stage='mixed-slot extra court recovery';
  const context=await newContext(1024);
  await context.addInitScript(prefix=>{
    localStorage.clear();sessionStorage.clear();
    const players=Array.from({length:34},(_,i)=>({id:`mixed-${i+1}`,name:`P${i+1}`,gender:'M',level:3,availFrom:0,availTo:5}));
    const court=(n,start)=>({court:n,teamA:players.slice(start,start+2),teamB:players.slice(start+2,start+4)});
    const courts=[[court(1,0)],[court(1,4),court(2,8),court(3,12)],...Array.from({length:4},()=>[court(1,16),court(2,20),court(3,24),court(4,28)])];
    const schedule=courts.map((lineups,i)=>({slot:i+1,courts:lineups,sitting:players.filter(p=>!lineups.some(c=>[...c.teamA,...c.teamB].some(q=>q.id===p.id))),playerState:[],repeatedCourts:[]}));
    const live=[{slot:1,court:0,displayCourt:0},...Array.from({length:3},(_,court)=>({slot:2,court,displayCourt:court+1}))].map((g,i)=>({...g,id:`mixed-live-${i}`,startedAt:Date.now()-60000,players:[...schedule[g.slot-1].courts[g.court].teamA,...schedule[g.slot-1].courts[g.court].teamB].map(p=>p.name)}));
    const values={players,'player-history':players,result:{planId:'mixed-plan',schedule,gamesPlayed:players.map(()=>0)},'live-games':live,'completed-games':[],'played-games':[],numCourts:4,totalMinutes:90,gameMinutes:15,staggerMode:'none','player-level-scale':5,'bank-level-scale':5,'active-tab':'live'};
    for(const[key,value]of Object.entries(values))localStorage.setItem(`${prefix}bp-${key}`,JSON.stringify(value));
    if(prefix)localStorage.setItem(`${prefix}bp-storage-seeded`,'1');
    Object.defineProperty(window,'ADMIN_PIN',{configurable:true,get:()=>null,set:()=>{}});
  },storagePrefix);
  const page=await context.newPage();activePage=page;page.setDefaultTimeout(10000);
  await page.goto(baseUrl,{waitUntil:'domcontentloaded'});
  const lane=n=>page.getByRole('region',{name:`Court ${n}`,exact:true});
  await expect(lane(1).getByRole('button',{name:'Finish game',exact:true})).toBeVisible();
  await lane(1).getByRole('button',{name:'Finish game',exact:true}).click();
  await expect(lane(1)).toContainText('P17');await expect(lane(1)).toContainText('P20');
  const read=()=>page.evaluate(prefix=>({live:JSON.parse(localStorage.getItem(`${prefix}bp-live-games`)),result:JSON.parse(localStorage.getItem(`${prefix}bp-result`))}),storagePrefix);
  let state=await read();assert.deepEqual(state.live.find(g=>g.displayCourt===0).players,['P17','P18','P19','P20']);
  await page.getByRole('button',{name:'Add court',exact:true}).click();
  const confirm=page.getByRole('dialog',{name:'Update upcoming games?',exact:true});
  if(await confirm.count())await confirm.getByRole('button',{name:'Update upcoming games',exact:true}).click();
  await expect(lane(5).getByRole('button',{name:'Start game',exact:true})).toBeEnabled();
  await lane(5).getByRole('button',{name:'Start game',exact:true}).click();
  state=await read();assert.equal(state.live.length,5);assert.equal(new Set(state.live.flatMap(g=>g.players)).size,20);
  const before=structuredClone(state);
  await lane(2).getByRole('button',{name:/Edit/}).click();
  await lane(2).locator('select').first().selectOption('P17');
  for(const label of ['This game only','Apply & regenerate after']){
    await lane(2).getByRole('button',{name:label,exact:true}).click();
    await expect(page.getByRole('status',{name:'Session change',exact:true})).toContainText('P17');
    assert.deepEqual(await read(),before,'busy-player edit changed live state or schedule');
  }
  await lane(2).getByRole('button',{name:'Cancel',exact:true}).click();
  await page.getByRole('button',{name:'Setup',exact:true}).click();
  const settings=page.getByText('Session settings',{exact:true}).locator('..');
  await settings.locator('summary').click();
  await settings.getByRole('button',{name:'5',exact:true}).click();
  await page.getByRole('button',{name:'Re-roll',exact:true}).click();
  const preview=page.getByRole('region',{name:'Reroll capacity preview',exact:true});
  await expect(preview).toBeVisible();
  assert.deepEqual(await preview.locator('tbody tr').first().locator('td').allTextContents(),['1','5','4']);
  await page.getByRole('checkbox',{name:'Reset session history before reroll',exact:true}).check();
  assert.deepEqual(await preview.locator('tbody tr').first().locator('td').allTextContents(),['1','5','5']);
  await page.getByRole('dialog',{name:'Reroll the schedule?',exact:true}).getByRole('button',{name:'Cancel',exact:true}).click();
  await context.close();console.log('PASS: mixed-slot 4→5 courts; Finish preserves reserved lineup, cross-slot live edits blocked, keep/reset capacity preview');
}

async function verifyPlayerViewer(newContext) {
  stage='live player viewer';
  let fixture={v:1,schema:3,planId:'player-test',revision:0,createdAt:Date.now(),
    ids:['a','b','c','d','e','f','g','h'],p:['A','B','C','D','E','F','G','H'].map(name=>[name,'M']),
    cfg:{g:15,c:1,sessionStart:'20:30',totalMinutes:45},
    slots:[{s:1,c:[[[0,1],[2,3]]],sit:[]},{s:2,c:[[[0,4],[5,6]]],sit:[]},{s:3,c:[[[1,2],[3,7]]],sit:[]}],
    runtime:{live:[{slot:1,court:0,displayCourt:0,players:['A','B','C','D'],startedAt:Date.now()-60000}],completed:[]},history:[]};
  const initial=structuredClone(fixture);
  const moduleCode=`
    const write=name=>{window.__readerWrites.push(name);throw new Error('Player attempted '+name)};
    export const isFirebaseConfigured=()=>true;
    export const loadWinLoss=()=>write('loadWinLoss');export const saveWinLoss=()=>write('saveWinLoss');
    export const createShare=()=>write('createShare');export const updateShare=()=>write('updateShare');
    export const watchRoom=()=>write('watchRoom'),transactRoom=()=>write('transactRoom');
    export const commitShare=()=>write('commitShare');export const performShareAction=()=>write('performShareAction');
    export const fetchShare=()=>write('fetchShare');
    export const subscribeShare=(id,onData,onError)=>{let stopped=false;window.__playerPush=data=>{if(!stopped)onData(data)};window.__playerError=onError;fetch('/__player_fixture').then(r=>r.json()).then(data=>{if(!stopped)onData(data)});return()=>{stopped=true}};
    export const subscribeShareConnection=(connected)=>{let stopped=false;window.__playerConnected=value=>{if(!stopped)connected(value)};queueMicrotask(()=>{if(!stopped)connected(true)});return()=>{stopped=true}};
  `;
  for(const width of [390,1024]) {
    fixture=structuredClone(initial);
    const context=await newContext(width);
    await context.route(/\/src\/firebase\.ts(?:\?|$)/,route=>route.fulfill({contentType:'text/javascript',body:moduleCode}));
    await context.route(/\/__player_fixture$/,route=>{assert.equal(route.request().method(),'GET');return route.fulfill({contentType:'application/json',body:JSON.stringify(fixture)});});
    await context.addInitScript(prefix=>{
      window.__readerWrites=[];
      if(!localStorage.getItem('reader-seeded')){
        localStorage.clear();sessionStorage.clear();
        localStorage.setItem(`${prefix}bp-players`,'personal-roster-sentinel');
        localStorage.setItem(`${prefix}bp-player-history`,'private-bank-sentinel');
        sessionStorage.setItem(`${prefix}bp-share-id`,'organizer-session-sentinel');
        localStorage.setItem('reader-seeded','1');
      }
    },storagePrefix);
    const page=await context.newPage();activePage=page;page.setDefaultTimeout(10000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(`${baseUrl}?view=players&share=-player-test`,{waitUntil:'domcontentloaded'});
    await expect(page.getByText('Receiving live updates',{exact:true})).toBeVisible();
    await expect(page.getByRole('tab',{name:'All games',exact:true})).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('article')).toHaveCount(3);
    await page.getByLabel('Choose your name',{exact:true}).selectOption('a');
    await expect(page.getByRole('tab',{name:'My games',exact:true})).toHaveAttribute('aria-selected','true');
    const push=async next=>{fixture=structuredClone(next);await page.evaluate(value=>window.__playerPush(value),fixture);};
    const first=fixture.runtime.live[0];
    await push({...fixture,revision:fixture.revision+1,history:[{id:`game-${width}`,planId:'player-test',slot:1,court:0,completedAt:first.startedAt+60000,startedAt:first.startedAt,durationMs:60000,
      teamA:[{id:'a',name:'A',gender:'M'},{id:'b',name:'B',gender:'M'}],teamB:[{id:'c',name:'C',gender:'M'},{id:'d',name:'D',gender:'M'}],waitingIds:['e','f','g','h']}],
      runtime:{completed:[first],live:[{slot:2,court:0,displayCourt:0,players:['A','E','F','H'],startedAt:Date.now()}]}});
    await expect(page.getByRole('region',{name:'Current games'})).toContainText('H');
    await expect(page.getByRole('region',{name:'Current games'})).not.toContainText('G (you)');
    const renamed={...fixture,revision:fixture.revision+1,p:fixture.p.map((p,i)=>i===0?['Renamed A','M']:p),runtime:{...fixture.runtime,live:fixture.runtime.live.map(game=>({...game,players:game.players.map(name=>name==='A'?'Renamed A':name)}))},
      slots:fixture.slots.map(slot=>slot.s===3?{...slot,c:[[[0,2],[3,7]]]}:slot)};
    await push(renamed);
    await expect(page.getByLabel('Choose your name',{exact:true})).toHaveValue('a');
    await expect(page.getByRole('region',{name:'Planned games'})).toContainText('Renamed A (you)');
    await expect(page.getByLabel('Choose your name',{exact:true}).locator('option')).toHaveCount(9);
    await page.getByRole('tab',{name:'All games',exact:true}).click();
    await expect(page.getByText('Played games (1)',{exact:true})).toBeVisible();
    await page.getByRole('tab',{name:'My games',exact:true}).click();
    await page.evaluate(()=>{window.__playerConnected(false);window.dispatchEvent(new Event('offline'));});
    await expect(page.getByText('Offline — showing last received games',{exact:true})).toBeVisible();
    await page.evaluate(()=>{window.dispatchEvent(new Event('online'));window.__playerConnected(true);});
    await expect(page.getByText('Receiving live updates',{exact:true})).toBeVisible();
    await page.reload({waitUntil:'domcontentloaded'});
    await expect(page.getByText('Receiving live updates',{exact:true})).toBeVisible();
    await expect(page.getByLabel('Choose your name',{exact:true})).toHaveValue('a');
    await expect(page.getByRole('tab',{name:'My games',exact:true})).toHaveAttribute('aria-selected','true');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`player ${width}px overflow`);
    await expect(page.getByRole('button',{name:/Finish game|Start game|Undo|Unlock|Edit|Generate|Save|Share/})).toHaveCount(0);
    assert.deepEqual(await page.evaluate(()=>window.__readerWrites),[]);
    const stored=await page.evaluate(prefix=>({roster:localStorage.getItem(`${prefix}bp-players`),bank:localStorage.getItem(`${prefix}bp-player-history`),session:sessionStorage.getItem(`${prefix}bp-share-id`),keys:Object.keys(localStorage)}),storagePrefix);
    assert.deepEqual({roster:stored.roster,bank:stored.bank,session:stored.session},{roster:'personal-roster-sentinel',bank:'private-bank-sentinel',session:'organizer-session-sentinel'});
    assert.deepEqual(stored.keys.sort(),[`${storagePrefix}bp-players`,`${storagePrefix}bp-player-history`,`${storagePrefix}bp-player-view:-player-test:selection`,'reader-seeded'].sort());
    assert.deepEqual(errors,[]);
    await page.screenshot({path:join(artifacts,`player-view-${width}.png`),fullPage:true});
    await context.close();
  }
  console.log('PASS: live read-only player view, 390/1024px; All/My identity, Finish/substitute/regenerate updates, rename/refresh, offline/reconnect and isolated storage');
}

async function verifyOrganizerHandoff(newContext) {
  stage='private organizer handoff';
  const records=new Map();let creates=0,reads=0;
  const moduleCode=`
    export const isFirebaseConfigured=()=>true;
    export const loadWinLoss=async()=>({});
    export const saveWinLoss=async()=>{};
    export const createShare=async data=>(await(await fetch('/__organizer_test',{method:'POST',body:JSON.stringify(data)})).json()).id;
    export const fetchShare=async id=>await(await fetch('/__organizer_test?id='+encodeURIComponent(id))).json();
    export const subscribeShare=()=>{throw new Error('Unexpected live subscription during handoff')};
    export const watchRoom=()=>{throw new Error('Unexpected co-organizer subscription during handoff')};
    export const transactRoom=()=>{throw new Error('Unexpected co-organizer update during handoff')};
    export const subscribeShareConnection=()=>()=>{};
    export const commitShare=()=>{throw new Error('Unexpected live commit during handoff')};
    export const performShareAction=()=>{throw new Error('Unexpected remote action during handoff')};
    export const updateShare=()=>{throw new Error('Unexpected update during handoff')};
  `;
  async function localTransport(context) {
    await context.addInitScript(()=>Object.defineProperty(window,'ADMIN_PIN',{configurable:true,get:()=>null,set:()=>{}}));
    await context.route(/\/src\/firebase\.ts(?:\?|$)/,route=>route.fulfill({contentType:'text/javascript',body:moduleCode}));
    await context.route(/\/__organizer_test(?:\?|$)/,async route=>{
      const request=route.request();
      if(request.method()==='POST'){
        creates++;const data=JSON.parse(request.postData());records.set('private-copy',data);
        await route.fulfill({contentType:'application/json',body:JSON.stringify({id:'private-copy'})});
      }else{reads++;const id=new URL(request.url()).searchParams.get('id');await route.fulfill({contentType:'application/json',body:JSON.stringify({status:'ok',data:records.get(id)})});}
    });
  }
  const sourceContext=await newContext(1280);await localTransport(sourceContext);
  await sourceContext.addInitScript(prefix=>{
    if(window!==window.top||localStorage.getItem('handoff-source'))return;
    localStorage.clear();sessionStorage.clear();
    const players=Array.from({length:35},(_,i)=>({id:`organizer-${i}`,name:`Organizer Player ${i+1}`,gender:i<14?'F':'M',level:i===0?5:3,aliases:i===0?['Private alias']:[],availFrom:0,availTo:11}));
    const values={players,'player-history':[{id:'bank-friend',name:'Bank-only friend',gender:'F',level:2}],numCourts:5,totalMinutes:180,gameMinutes:15,sessionStart:'20:30',staggerMode:'custom','prefer-mixed-teams':true,'preferred-pairs':[[players[0].name,players[14].name]],'quality-weights':{gender:15,levels:7,partners:3,opponents:1,preferred:12,waiting:0},'player-level-scale':5,'bank-level-scale':5};
    for(const[key,value]of Object.entries(values))localStorage.setItem(`${prefix}bp-${key}`,JSON.stringify(value));
    if(prefix)localStorage.setItem(`${prefix}bp-storage-seeded`,'1');localStorage.setItem('handoff-source','1');
  },storagePrefix);
  const source=await sourceContext.newPage();activePage=source;source.setDefaultTimeout(10000);
  const failures=[];source.on('pageerror',error=>failures.push(error.message));
  await source.goto(baseUrl,{waitUntil:'domcontentloaded'});
  await source.getByRole('button',{name:/Generate/}).click();
  const current=page=>page.getByRole('heading',{name:'Current game',exact:true}).locator('..');
  await expect(current(source).getByRole('button',{name:'Finish game',exact:true})).toHaveCount(5);
  const timerEpoch=Date.now();await source.clock.setFixedTime(timerEpoch);
  await expect(source.getByRole('button',{name:'Start session timers',exact:true})).toBeVisible();
  const sourceStarts=()=>source.evaluate(prefix=>JSON.parse(localStorage.getItem(`${prefix}bp-live-games`)),storagePrefix);
  assert.ok((await sourceStarts()).every(g=>g.startedAt===undefined),'preparation must not start clocks');
  await source.getByRole('button',{name:'Start session timers',exact:true}).click();
  await expect(current(source).getByText('Elapsed 00:00',{exact:true})).toHaveCount(5);
  await expect(current(source).getByLabel('Matchup quality score')).toHaveCount(5);
  const breakdown=current(source).getByLabel('Game quality breakdown',{exact:true}).first();
  await breakdown.locator('summary').click();
  await expect(breakdown.getByRole('columnheader',{name:'Points',exact:true})).toBeVisible();
  await expect(breakdown).toContainText('Waiting priority is separate');
  await breakdown.locator('summary').click();
  const waitingPanel=page=>page.getByLabel('Player waiting times',{exact:true});
  await waitingPanel(source).locator('summary').click();
  await expect(waitingPanel(source).getByText('00:00',{exact:true})).toHaveCount(15);
  assert.ok((await sourceStarts()).every(g=>g.startedAt===timerEpoch));
  await source.clock.setFixedTime(timerEpoch+45000);await source.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await expect(current(source).getByText('Elapsed 00:45',{exact:true})).toHaveCount(5);
  await expect(waitingPanel(source).getByText('00:45',{exact:true})).toHaveCount(15);
  async function finish(page,count){
    await current(page).getByRole('button',{name:'Finish game',exact:true}).first().click();
    const past=page.getByRole('button',{name:`Past games (${count})`,exact:true});
    const lookahead=page.getByRole('button',{name:'Use next playable game',exact:true});
    const substitute=page.getByRole('button',{name:'Substitute unavailable players',exact:true});
    await expect.poll(async()=>await past.count()>0||await lookahead.count()>0||await substitute.count()>0).toBe(true);
    if(await lookahead.count())await lookahead.click();else if(await substitute.count())await substitute.click();
    await expect(past).toBeVisible();
  }
  await finish(source,1);
  const sourceHistory=await source.evaluate(prefix=>JSON.parse(localStorage.getItem(`${prefix}bp-played-games`)),storagePrefix);
  assert.deepEqual({startedAt:sourceHistory[0].startedAt,completedAt:sourceHistory[0].completedAt,durationMs:sourceHistory[0].durationMs},
    {startedAt:timerEpoch,completedAt:timerEpoch+45000,durationMs:45000});
  assert.equal(await waitingPanel(source).locator('tbody tr td:last-child').evaluateAll(cells=>cells.reduce((sum,cell)=>sum+Number(cell.textContent),0)),4);
  await source.getByRole('button',{name:'Setup',exact:true}).click();
  await source.getByRole('button',{name:'Copy setup and player bank',exact:true}).click();
  const field=source.getByRole('textbox',{name:'Private transfer link',exact:true});await expect(field).toBeVisible();
  const transferUrl=await field.inputValue();const key=new URL(transferUrl).hash;
  assert.ok(key.startsWith('#key='));assert.equal(new URL(transferUrl).searchParams.has('key'),false);
  const storedEnvelope=JSON.stringify(records.get('private-copy'));
  assert.ok(!storedEnvelope.includes('Organizer Player'));assert.ok(!storedEnvelope.includes('Private alias'));assert.ok(!storedEnvelope.includes(key.slice(5)));
  const targetContext=await newContext(1024);await localTransport(targetContext);
  await targetContext.addInitScript(prefix=>{
    if(window!==window.top||localStorage.getItem('handoff-target'))return;
    localStorage.clear();sessionStorage.clear();
    const p={id:'target-only',name:'Target-only player',gender:'M',level:4,availFrom:0,availTo:11};
    localStorage.setItem(`${prefix}bp-players`,JSON.stringify([p]));localStorage.setItem(`${prefix}bp-player-history`,JSON.stringify([p]));
    localStorage.setItem(`${prefix}bp-player-level-scale`,'5');localStorage.setItem(`${prefix}bp-bank-level-scale`,'5');
    if(prefix)localStorage.setItem(`${prefix}bp-storage-seeded`,'1');localStorage.setItem('handoff-target','1');
  },storagePrefix);
  const target=await targetContext.newPage();activePage=target;target.setDefaultTimeout(10000);target.on('pageerror',e=>failures.push(e.message));
  await target.clock.setFixedTime(timerEpoch+45000);
  await target.goto(transferUrl,{waitUntil:'domcontentloaded'});
  await expect(target.getByRole('button',{name:'Use on this device',exact:true})).toBeVisible();
  const read=async page=>page.evaluate(prefix=>Object.fromEntries(['players','player-history','preferred-pairs','quality-weights','played-games','live-games','waiting-clock'].map(k=>[k,JSON.parse(localStorage.getItem(`${prefix}bp-${k}`))])),storagePrefix);
  assert.equal((await read(target)).players[0].name,'Target-only player');
  await target.getByRole('button',{name:'Use on this device',exact:true}).click();
  await expect(target.getByRole('region',{name:'Session mode'})).toContainText('This device only');
  let imported=await read(target);
  assert.equal(imported.players.length,35);assert.equal(imported.players[0].level,5);assert.deepEqual(imported.players[0].aliases,['Private alias']);
  assert.equal(imported['quality-weights'].levels,7);assert.deepEqual(imported['preferred-pairs'],[['Organizer Player 1','Organizer Player 15']]);
  assert.ok(imported['player-history'].some(p=>p.name==='Target-only player'&&p.level===4));assert.ok(imported['player-history'].some(p=>p.name==='Bank-only friend'&&p.level===2));
  assert.equal(imported['played-games'].length,1);assert.equal(imported['live-games'].length,5);
  assert.deepEqual(imported['played-games'],sourceHistory);
  assert.deepEqual(imported['live-games'].map(g=>g.startedAt),(await sourceStarts()).map(g=>g.startedAt));
  assert.deepEqual(imported['waiting-clock'],(await read(source))['waiting-clock']);
  assert.equal(imported['waiting-clock'].trackingStartedAt,timerEpoch);
  await expect(current(target).getByText('Elapsed 00:45',{exact:true})).toHaveCount(4);
  await expect(current(target).getByText('Elapsed 00:00',{exact:true})).toHaveCount(1);
  assert.equal(new URL(target.url()).search,'');assert.equal(new URL(target.url()).hash,'');
  await target.reload({waitUntil:'domcontentloaded'});
  await expect(target.getByRole('button',{name:'Past games (1)',exact:true})).toBeVisible();
  assert.equal((await read(target)).players[0].level,5);
  await expect(current(target).getByText('Elapsed 00:45',{exact:true})).toHaveCount(4);
  assert.deepEqual((await read(target))['live-games'].map(g=>g.startedAt),imported['live-games'].map(g=>g.startedAt));
  assert.deepEqual((await read(target))['waiting-clock'],imported['waiting-clock']);
  await waitingPanel(target).locator('summary').click();
  await expect(waitingPanel(target).getByRole('columnheader',{name:'Slots waited',exact:true})).toBeVisible();
  await finish(target,2);assert.equal((await read(source))['played-games'].length,1);
  assert.equal(await waitingPanel(target).locator('tbody tr td:last-child').evaluateAll(cells=>cells.reduce((sum,cell)=>sum+Number(cell.textContent),0)),8);
  const finishedHistory=(await read(target))['played-games'];
  assert.ok(finishedHistory.every(game=>game.durationMs===game.completedAt-game.startedAt));
  await target.getByRole('button',{name:'Undo last action',exact:true}).click();
  await expect(target.getByRole('button',{name:'Past games (1)',exact:true})).toBeVisible();
  assert.deepEqual((await read(target))['played-games'],imported['played-games']);
  assert.deepEqual((await read(target))['live-games'].map(game=>game.startedAt),imported['live-games'].map(game=>game.startedAt));
  await target.getByRole('button',{name:'Past games (1)',exact:true}).click();
  await expect(target.getByRole('region',{name:'Playing time statistics',exact:true})).toBeVisible();
  await expect(target.getByText('Played 00:45',{exact:true})).toBeVisible();
  await target.getByRole('button',{name:'Live session',exact:true}).click();
  assert.equal(creates,1);assert.equal(reads,1);assert.equal(JSON.stringify(records.get('private-copy')),storedEnvelope);
  await assertLayout(target,'iPad organizer handoff');assert.deepEqual(failures,[]);
  await target.screenshot({path:join(artifacts,'organizer-handoff-ipad.png'),fullPage:true});
  await sourceContext.close();await targetContext.close();
  console.log('PASS: private organizer transfer; 35 players, levels/preferences/history, explicit import, target bank, refresh and independent Finish; encrypted transport only');
}

async function verifyHistoryRecovery(newContext) {
  stage = 'five-court history recovery';
  const context = await newContext(1280);
  const page = await context.newPage(); activePage = page;
  page.setDefaultTimeout(10000);
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.evaluate(prefix => {
    localStorage.clear(); sessionStorage.clear();
    const players = Array.from({length:32}, (_,i)=>({id:`history-p${i}`,name:`History Player ${i+1}`,gender:i<14?'F':'M',availFrom:0,availTo:2,level:3}));
    const schedule = Array.from({length:3},(_,i)=>({slot:i+1,courts:Array.from({length:5},(_,c)=>({court:c+1,teamA:players.slice(c*4,c*4+2),teamB:players.slice(c*4+2,c*4+4)})),sitting:players.slice(20),repeatedCourts:[],playerState:[]}));
    const values = {players,result:{planId:'history-fixture',schedule,gamesPlayed:players.map(()=>0)},numCourts:5,totalMinutes:45,gameMinutes:15,staggerMode:'custom','completed-games':[0,1,2].map(c=>({slot:1,court:c})), 'active-tab':'setup'};
    for(const [key,value] of Object.entries(values)) localStorage.setItem(`${prefix}bp-${key}`,JSON.stringify(value));
    if(prefix) localStorage.setItem(`${prefix}bp-storage-seeded`,'1');
  },storagePrefix);
  await page.reload({waitUntil:'domcontentloaded'});
  const nav = name => page.getByRole('button',{name,exact:true});
  const read = () => page.evaluate(prefix=>Object.fromEntries(['result','played-games','history-epoch'].map(key=>[key,JSON.parse(localStorage.getItem(`${prefix}bp-${key}`))])),storagePrefix);
  await expect(nav('Past games (3)')).toBeVisible();
  await nav('Re-roll').click();
  await expect(page.getByRole('button',{name:'Keep history & reroll',exact:true})).toBeVisible();
  await nav('Cancel').click();
  assert.equal((await read()).result.planId,'history-fixture');
  await nav('Re-roll').click(); await nav('Keep history & reroll').click();
  await expect.poll(async()=> (await read()).result.planId).not.toBe('history-fixture');
  let saved = await read();
  assert.equal(saved['played-games'].length,3);
  assert.equal(saved.result.schedule.reduce((n,slot)=>n+slot.courts.length,0),12);
  const keptId=saved.result.planId;
  await page.reload({waitUntil:'domcontentloaded'});
  await expect(nav('Past games (3)')).toBeVisible();
  assert.equal((await read()).result.planId,keptId);
  await nav('Setup').click(); await nav('Re-roll').click();
  await page.getByRole('checkbox',{name:'Reset session history'}).check();
  await nav('Reset history & reroll').click();
  await expect.poll(async()=> (await read())['history-epoch']).toBe(1);
  saved=await read(); assert.equal(saved['played-games'].length,0);
  assert.equal(saved.result.schedule.reduce((n,slot)=>n+slot.courts.length,0),15);
  await context.close();
}

async function verifySessionWorkflows(newContext) {
  for (const width of [1280, 390]) for (const courts of [2, 3, 4, 5]) {
    stage = `${width}px/${courts}-court session workflow`;
    const context = await newContext(width);
    const page = await context.newPage();
    activePage = page;
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // A persisted fixture makes history and availability checks independent of shuffle.
    await page.addInitScript(courts => {
      // Init scripts also run in reCAPTCHA's same-origin about:blank child frames.
      if (window !== window.top) return;
      const players = Array.from({ length: 24 }, (_, i) => ({ name: i === 0 ? 'Alexandra Montgomery' : i === 23 ? 'Jordan Williamson' : `Session Player ${String(i + 1).padStart(2, '0')}`, gender: 'M', availFrom: i === 23 ? 4 : 0, availTo: 5 }));
      const schedule = Array.from({ length: 6 }, (_, i) => ({ slot: i + 1, courts: Array.from({ length: courts }, (_, c) => ({ court: c + 1, teamA: players.slice(c * 4, c * 4 + 2), teamB: players.slice(c * 4 + 2, c * 4 + 4) })), sitting: players.slice(courts * 4), repeatedCourts: [], playerState: [] }));
      localStorage.clear(); sessionStorage.clear();
      for (const [key, value] of Object.entries({ players, result: { schedule, gamesPlayed: players.map(() => 6) }, numCourts: courts, totalMinutes: 90, gameMinutes: 15, staggerMode: 'custom', 'is-confirmed': true, scores: { s1c0: { a: '21', b: '18', applied: true, teamA: players.slice(0, 2).map(p => p.name), teamB: players.slice(2, 4).map(p => p.name) } } })) localStorage.setItem(`bp-${key}`, JSON.stringify(value));
    }, courts);
    const lane = n => page.getByRole('region', { name: `Court ${n}`, exact: true });
    const next = () => page.getByRole('heading', { name: 'Next game', exact: true }).locator('..');
    const stored = key => page.evaluate(({ key, prefix }) => JSON.parse(localStorage.getItem(`${prefix}bp-${key}`)), { key, prefix: storagePrefix });
    const snapshot = () => page.evaluate(prefix => Object.fromEntries(
      ['result', 'players', 'scores', 'courtOverrides', 'saved-plans', 'is-confirmed'].map(key => [key, JSON.parse(localStorage.getItem(`${prefix}bp-${key}`))]),
    ), storagePrefix);
    const nav = name => page.getByRole('button', { name, exact: true });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await expect(nav('Live session')).toHaveAttribute('aria-current', 'page');
    // Wait for every unseeded snapshot value, including legacy player normalization.
    await expect.poll(async () => {
      const state = await snapshot();
      return {
        levels: state.players?.map(player => player.level),
        courtOverrides: state.courtOverrides,
        savedPlans: state['saved-plans'],
      };
    }).toEqual({ levels: Array(24).fill(3), courtOverrides: {}, savedPlans: [] });
    await assertLayout(page, `${stage}/ready`);
    if (courts === 4) {
      await lane(1).getByRole('button', { name: 'Edit', exact: true }).click();
      await assertLayout(page, `${stage}/edit`);
      await lane(1).getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    for (let n = 1; n <= courts; n++) await lane(n).getByRole('button', { name: 'Start game', exact: true }).click();
    if (courts === 4) {
      const finish = lane(1).getByRole('button', { name: 'Finish game', exact: true });
      const buttonHeight = await finish.evaluate(button => button.getBoundingClientRect().height);
      assert.ok(buttonHeight >= (width <= 600 ? 44 : 48), `${stage}: the Finish button has a large touch target`);
      const [first, second, third, fourth] = await Promise.all([1, 2, 3, 4].map(n => lane(n).boundingBox()));
      assert.ok(first && second && third && fourth, `${stage}: four court cards are present`);
      assert.ok(Math.max(third.y + third.height, fourth.y + fourth.height) - first.y <= page.viewportSize().height,
        `${stage}: all four current courts fit within one viewport after scrolling to the grid`);
      assert.ok([second, third, fourth].every(court => court.y === first.y), `${stage}: courts share one row`);
      assert.ok(first.x < second.x && second.x < third.x && third.x < fourth.x, `${stage}: courts run left to right`);
      const scrolls = await page.getByRole('region', { name: 'Court rows' })
        .evaluate(board => board.scrollWidth > board.clientWidth);
      assert.equal(scrolls, width < 4 * 224 + 32, `${stage}: court rows scroll only when they cannot fit`);
    }
    const original = await snapshot();
    const lineups = [];
    for (let n = 1; n <= courts; n++) {
      await expect(lane(n).getByRole('button', { name: 'Finish game', exact: true })).toBeEnabled();
      lineups.push(await stableCourtText(lane(n)));
    }
    async function assertCurrent() {
      for (let n = 1; n <= courts; n++) assert.equal(await stableCourtText(lane(n)), lineups[n - 1], `${stage}: live lane ${n} changed`);
      assert.deepEqual((await stored('result')).schedule[0], original.result.schedule[0]);
      assert.deepEqual(await stored('scores'), original.scores);
    }
    await nav('Setup').click();
    await expect(nav('Setup')).toHaveAttribute('aria-current', 'page');
    await expect(nav('Re-roll')).toBeVisible();
    // Setup retains the board below its editing controls by design.
    await expect(page.getByRole('region', { name: 'Live session board', exact: true })).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${stage}: Setup overflow`);
    await page.screenshot({ path: join(artifacts, `setup-${width}-${courts}.png`), fullPage: true, timeout: 5000 });
    await nav('Live session').click();
    await expect(nav('Live session')).toHaveAttribute('aria-current', 'page');
    await expect(nav('Re-roll')).toHaveCount(0);
    await assertCurrent();
    const dialog = page.getByRole('dialog', { name: 'Update upcoming games?', exact: true });
    const undo = nav('Undo last action');
    const capacity = courts === 5 ? 4 : courts + 1;
    const change = nav(courts === 5 ? 'Remove court' : 'Add court');
    await change.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.deepEqual(await snapshot(), original, 'cancel must not mutate the session');
    await change.click();
    await dialog.getByRole('button', { name: 'Update upcoming games', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(await stored('courtOverrides'), { 2: capacity });
    await expect(next().locator('.schedule-grid > div')).toHaveCount(capacity);
    await assertCurrent();
    await assertLayout(page, `${stage}/capacity`);
    await undo.click();
    assert.deepEqual(await snapshot(), original, 'undo must restore confirmed schedule and archive atomically');
    await expect(undo).toBeDisabled();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await assertCurrent();
    // Commit both directions, including removal while all original courts remain live.
    for (const [command, target] of [['Remove court', courts - 1], ['Add court', courts]]) {
      await nav(command).click();
      if (await dialog.count()) await dialog.getByRole('button', { name: 'Update upcoming games', exact: true }).click();
      await expect(page.getByRole('status', { name: 'Session change', exact: true })).toContainText(`slot 2. ${target} court`);
      assert.deepEqual(await stored('courtOverrides'), { 2: target });
      await expect(next().locator('.schedule-grid > div')).toHaveCount(target);
      await assertCurrent();
    }
    const availability = name => page.getByRole('group', { name: `Availability for ${name}`, exact: true });
    await availability('Jordan Williamson').getByRole('button', { name: 'Here now', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Session change', exact: true })).toContainText('Jordan Williamson here now');
    assert.equal((await stored('players')).find(p => p.name === 'Jordan Williamson').availFrom, 1);
    assert.ok((await stored('result')).schedule.slice(1).some(s => s.courts.some(c => [...c.teamA, ...c.teamB].some(p => p.name === 'Jordan Williamson'))), 'arrival must enter future games');
    await assertCurrent();
    const beforeDeparture = await snapshot();
    await availability('Alexandra Montgomery').getByRole('button', { name: 'Leaving', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Session change', exact: true })).toContainText('Alexandra Montgomery leaving from slot 2');
    assert.ok((await stored('result')).schedule.slice(1).every(s => s.courts.every(c => [...c.teamA, ...c.teamB].every(p => p.name !== 'Alexandra Montgomery'))), 'departure must be absent from future games');
    await assertCurrent();
    await undo.click();
    assert.deepEqual(await snapshot(), beforeDeparture, 'undo departure must retain arrival and capacity');
    await expect(undo).toBeDisabled();
    await assertCurrent();
    await assertLayout(page, `${stage}/availability-undo`);
    await page.screenshot({ path: join(artifacts, `live-${width}-${courts}.png`), fullPage: true, timeout: 5000 });
    assert.deepEqual(errors, [], `uncaught app errors at ${stage}`);
    await context.close();
    console.log(`PASS: ${stage}; Setup return, arrival/departure, add/remove, cancel, undo; no clipping/overlap`);
  }
}

async function verifyQuarantine(newContext) {
  for (const width of [1280, 390]) {
    stage = `${width}px quarantine workflow`;
    const context = await newContext(width);
    const page = await context.newPage();
    activePage = page;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.evaluate(prefix => {
      localStorage.clear(); sessionStorage.clear();
      const players = Array.from({ length: 12 }, (_, i) => ({ name: i === 0 ? 'Arm' : i === 1 ? 'Sitan' : i === 2 ? 'Eamon' : `Player ${i + 1}`, gender: 'M', level: i % 3 + 1, availFrom: 0, availTo: 5 }));
      localStorage.setItem('bp-players', JSON.stringify(players));
      localStorage.setItem('bp-player-history', JSON.stringify(players));
      localStorage.setItem('bp-totalMinutes', '90');
      sessionStorage.setItem(`${prefix}bp-admin`, window.ADMIN_PIN);
    }, storagePrefix);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const stored = key => page.evaluate(({ key, prefix }) => JSON.parse(localStorage.getItem(`${prefix}bp-${key}`)), { key, prefix: storagePrefix });
    await expect.poll(async () => ((await stored('players')) ?? []).slice(0, 3).map(p => p.level)).toEqual([1, 3, 5]);
    await expect(page.getByRole('group', { name: 'Level for Arm', exact: true })).toBeVisible();
    const armRow = page.getByText('Arm', { exact: true }).locator('..');
    await armRow.getByRole('button', { name: '4', exact: true }).click();
    const levelButton=page.getByRole('group',{name:'Level for Arm',exact:true}).getByRole('button',{name:'4',exact:true});
    await expect(levelButton).toHaveAttribute('aria-pressed','true');
    const bounds=await levelButton.boundingBox();assert.ok(bounds.width>=44&&bounds.height>=44,'level controls need touch-sized targets');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'admin roster must fit the viewport');
    await page.screenshot({path:join(artifacts,`admin-levels-${width}.png`),fullPage:true});
    await page.getByRole('button', { name: 'Levels', exact: true }).click();
    const level = page.getByRole('combobox', { name: 'Level for Arm', exact: true });
    await expect(level).toHaveValue('4');
    const levelBounds = await level.boundingBox();
    assert.ok(levelBounds.width >= 44 && levelBounds.height >= 44, 'rating selector needs a touch-sized target');
    await page.getByText('Copy or export levels').click();
    await expect(page.getByRole('link', { name: 'Export CSV' })).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Levels must fit the viewport');
    await page.getByRole('button', { name: 'Setup', exact: true }).click();
    for (const name of ['Arm', 'Sitan', 'Eamon']) await page.getByRole('button', { name: `Quarantine ${name}`, exact: true }).click();
    const box = page.getByRole('region', { name: 'Quarantine', exact: true });
    await expect(box.getByRole('button', { name: /^Return .* to available$/ })).toHaveCount(3);
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal((await stored('players')).find(p => p.name === 'Arm').level, 4);
    await page.getByRole('button', { name: /Generate/ }).click();
    await expect(page.getByRole('button', { name: 'Live session', exact: true })).toHaveAttribute('aria-current', 'page');
    const lab = page.locator('summary').filter({ hasText: 'Session lab' }).locator('..');
    const nav = name => page.getByRole('button', { name, exact: true });
    await lab.locator('summary').first().click();
    await nav('Save new events').click();
    await nav('Pause feed').click();
    const excluded = ['Arm', 'Sitan', 'Eamon'];
    const generatedNames = async () => (await stored('result')).schedule.flatMap(slot => slot.courts.flatMap(c => [...c.teamA, ...c.teamB])).map(p => p.name);
    assert.ok((await generatedNames()).every(name => !excluded.includes(name)));
    await assertLayout(page, stage);
    assert.equal(await page.getByText('Skip next', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Quarantine Player 4', exact: true }).click();
    await expect(box.getByRole('button', { name: 'Return Player 4 to available' })).toBeVisible();

    await nav('Resume feed').click();
    await nav('Stop saving').click();
    await nav('Download saved log').click();
    await expect(lab.getByRole('status')).toHaveText(/Exported [1-9]/);
    assert.ok(await lab.evaluate(el => el.scrollWidth <= el.clientWidth), 'session lab fits screen');
    await lab.screenshot({ path: join(artifacts, `lab-${width}.png`) });
    await lab.locator('summary').first().click();
    // A current game can finish; remaining games must keep the player excluded.
    const plan = await stored('result');
    assert.ok(plan.schedule.slice(1).flatMap(slot => slot.courts.flatMap(c => [...c.teamA, ...c.teamB])).every(p => ![...excluded, 'Player 4'].includes(p.name)));
    await page.getByRole('button', { name: 'Setup', exact: true }).click();
    await expect(box.getByRole('button', { name: 'Return Arm to available' })).toBeVisible();
    await box.getByRole('button', { name: 'Return Arm to available' }).click();
    await expect.poll(async () => (await stored('players')).find(p => p.name === 'Arm').quarantined).toBe(false);
    assert.ok((await generatedNames()).includes('Arm'));
    await page.getByRole('button', { name: 'Live session', exact: true }).click();
    await assertLayout(page, `${stage}/returned`);
    await box.screenshot({ path: join(artifacts, `quarantine-${width}.png`) });
    const endAll = nav('End all games');
    await expect(endAll).toBeEnabled();
    await endAll.scrollIntoViewIfNeeded();
    assert.ok(await endAll.evaluate(el => el.clientHeight >= 42 && el.scrollWidth <= el.clientWidth));
    await page.screenshot({ path: join(artifacts, `end-all-${width}.png`) });
    const active = await stored('live-games');
    page.once('dialog', dialog => dialog.accept());
    await endAll.click();
    await expect.poll(() => stored('live-games')).toEqual([]);
    await expect.poll(async () => (await stored('played-games')).length).toEqual(active.length);
    await page.getByTitle('Undo last action').click();
    await expect.poll(() => stored('live-games')).toEqual(active);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`PASS: ${stage}; five-level migration, rating edit, quarantine reload/generation/return`);
  }
}

let browser;
let activePage;
let stage = 'startup';
let timedOut = false;
const watchdog = setTimeout(() => {
  timedOut = true;
  console.error(`E2E timed out after 180s during ${stage}`);
  void browser?.close();
  server.kill('SIGTERM');
}, 180000);

try {
  await waitForServer();
  browser = await chromium.launch({ headless: true, timeout: 10000 });
  async function newContext(width) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    // Keep browser fixtures local: optional integrations must not write to cloud data.
    await context.addInitScript(() => {
      for (const key of ['FIREBASE_CONFIG', 'RECAPTCHA_SITE_KEY', 'SHARE_API_BASE']) {
        Object.defineProperty(window, key, { configurable: true, get: () => null, set: () => {} });
      }
    });
    // Local assets and app failures remain visible.
    await context.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, route => route.abort());
    return context;
  }
  if(process.env.E2E_SCENARIO==='co') await verifyCo(newContext,baseUrl);
  else if(process.env.E2E_SCENARIO==='blocked') await verifyBlockedQueue(newContext);
  else if(process.env.E2E_SCENARIO==='mixed-court-recovery') {
    await verifyMixedSlotCourtRecovery(newContext);
  } else {
  const context = await newContext(1280);
  const page = await context.newPage();
  activePage = page;
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Setup', exact: true })).toBeVisible();

  let playerNames = [];
  const current = () => page.getByRole('heading', { name: 'Current game' }).locator('..');
  const next = () => page.getByRole('heading', { name: 'Next game' }).locator('..');

  async function setup(courtCount, playerCount) {
    // Clear after the old document unloads so its pending effects cannot repopulate the fixture.
    await page.addInitScript(() => { if (window === window.top) { localStorage.clear(); sessionStorage.clear(); } });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Setup', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: 'Live session', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: /Load defaults/ }).click();
    playerNames = Array.from({ length: playerCount }, (_, i) => i < 12 ? `Player ${String(i + 1).padStart(2, '0')}` : `E2E Player ${i + 1}`);
    for (const name of playerNames.slice(12)) {
      await page.getByPlaceholder('Player name').fill(name);
      await page.getByRole('button', { name: 'ADD', exact: true }).click();
    }
    const courtsControl = page.getByText('Courts', { exact: true }).locator('..');
    await courtsControl.getByRole('button', { name: String(courtCount), exact: true }).click();
    assert.equal(await page.getByText(new RegExp(`${courtCount} courts`)).count(), 1, `E2E setup should select ${courtCount} courts`);
    await page.getByRole('button', { name: /Generate/ }).click();
    await expect(page.getByRole('button', { name: 'Live session', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(current().getByRole('button', { name: 'Finish game', exact: true })).toHaveCount(courtCount);
    await expect(page.getByPlaceholder('Player name')).toHaveCount(0);
  }

  async function assertVisibleCourts(courtCount, step) {
    const sections = [];
    if (await current().count()) sections.push(current());
    if (await next().count()) sections.push(next());
    let totalVisible = 0;
    for (const section of sections) {
      const cards = section.locator('.schedule-grid > div');
      const cardTexts = await cards.allTextContents();
      assert.ok(cardTexts.length <= courtCount, `too many visible courts at step ${step}`);
      const seenBySlot = new Map();
      for (const cardText of cardTexts) {
        const names = playerNames.filter(name => cardText.includes(name));
        assert.equal(names.length, 4, `court should contain exactly four players at step ${step}`);
        assert.equal(new Set(names).size, 4, `court should not duplicate a player at step ${step}`);
        const slot = cardText.match(/SLOT\s+(\d+)/)?.[1] ?? 'unknown';
        const seen = seenBySlot.get(slot) ?? new Set();
        for (const name of names) {
          assert.ok(!seen.has(name), `player ${name} appears on two courts in the same view at step ${step}`);
          seen.add(name);
        }
        seenBySlot.set(slot, seen);
      }
      totalVisible += cardTexts.length;
    }
    assert.ok(totalVisible > 0, `queue should show a non-empty court at step ${step}`);
    const visibleRepeatWarnings = await Promise.all(sections.map(section => section.getByText(/⚠ repeat group/).count()));
    assert.ok(visibleRepeatWarnings.reduce((sum, count) => sum + count, 0) <= Math.max(2, courtCount), `too many repeated groups at step ${step}`);
  }

  let completed = 0;
  let maxLive = 0;
  for (const { courtCount, playerCount } of [{ courtCount: 2, playerCount: 13 }, { courtCount: 3, playerCount: 13 }, { courtCount: 4, playerCount: 16 }, { courtCount: 5, playerCount: 20 }]) {
    stage = `${courtCount}-court generation`;
    await setup(courtCount, playerCount);
    assert.equal(await current().getByText('● LIVE').count(), courtCount, `new schedules should start all ${courtCount} courts`);
    for (let step = 0; step < 10; step++) {
      stage = `${courtCount}-court game ${step + 1}`;
      const liveCount = () => current().getByText('● LIVE').count();
      for (let pass = 0; pass < courtCount + 1 && await liveCount() < courtCount; pass++) {
        for (const section of [current, next]) {
          if (await liveCount() >= courtCount) break;
          const start = section().getByRole('button', { name: 'Start game', exact: true }).first();
          if (await start.count() && await start.isEnabled()) {
            const before = await liveCount();
            await start.click();
            await expect.poll(liveCount).toBe(before + 1);
          }
        }
      }
      const live = await liveCount();
      maxLive = Math.max(maxLive, live);
      assert.ok(live <= courtCount, `live queue exceeded ${courtCount} courts at step ${step}`);
      if (courtCount >= 4) {
        assert.equal(live, courtCount, `all configured courts should remain live at step ${step}`);
      }
      await assertVisibleCourts(courtCount, `${courtCount}-court/${step}`);

      if (step === 3) {
        // Edit a waiting game so active courts remain live while its roster is
        // changed, matching the real substitution workflow.
        const editSection = await next().count() ? next : current;
        const edit = editSection().getByRole('button', { name: /Edit/ }).first();
        await expect(edit).toBeVisible();
        {
          await edit.click();
          const picker = editSection().locator('select').first();
          await expect(picker).toBeVisible();
          {
            const currentValue = await picker.inputValue();
            const replacement = (await picker.locator('option').evaluateAll(options => options.map(option => option.value))).find(value => value !== currentValue);
            assert.ok(replacement, `no replacement at ${stage}`);
            await picker.selectOption(replacement);
            await editSection().getByRole('button', { name: 'This game only' }).first().click();
            await expect(picker).toHaveCount(0);
            await assertVisibleCourts(courtCount, `${courtCount}-court/edit`);
          }
        }
      }

      const done = current().getByRole('button', { name: 'Finish game', exact: true }).first();
      if (await done.count()) {
        // Editing a queued slot can invalidate that slot's old completed references.
        const completedBefore = Number((await page.getByRole('button', { name: /^Past games/ }).textContent()).match(/\((\d+)\)/)?.[1] ?? 0);
        await done.click();
        const past = page.getByRole('button', { name: `Past games (${completedBefore + 1})`, exact: true });
        const useNextPlayable = page.getByRole('button', { name: 'Use next playable game', exact: true });
        const substituteUnavailable = page.getByRole('button', { name: 'Substitute unavailable players', exact: true });
        await expect.poll(async () => await past.count() > 0 || await substituteUnavailable.count() > 0).toBe(true);
        if (await useNextPlayable.count()) await useNextPlayable.click();
        else if (await substituteUnavailable.count()) await substituteUnavailable.click();
        await expect(past).toBeVisible();
        completed++;
      } else {
        throw new Error(`session stalled after ${completed} completed games (${courtCount} courts, step ${step})`);
      }
    }
    console.log(`PASS: 10 games on ${courtCount} courts (desktop)`);
  }

  assert.equal(completed, 40, 'the multi-court flow should complete every game');
  assert.equal(maxLive, 5, 'the smoke test should exercise five courts');
  assert.deepEqual(errors, [], 'uncaught app errors during multi-court flow');
  await context.close();
  // Session-mode workflows are exercised below at desktop and mobile widths.
  await verifyCo(newContext,baseUrl);
  await verifySessionWorkflows(newContext);
  await verifyQuarantine(newContext);
  await verifyHistoryRecovery(newContext);
  await verifyOrganizerHandoff(newContext);
  await verifyPlayerViewer(newContext);
  await verifyBlockedQueue(newContext);
  await verifyMixedSlotCourtRecovery(newContext);
  assert.equal(timedOut, false, 'E2E deadline exceeded');
  console.log(`E2E smoke passed: ${completed} games, max ${maxLive} live courts; 8 desktop/mobile workflows. Screenshots: ${artifacts}`);
  }
} catch (error) {
  console.error(`E2E failed during ${stage}`);
  if (activePage && !activePage.isClosed()) await activePage.screenshot({ path: join(artifacts, 'failure.png'), fullPage: true, timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  clearTimeout(watchdog);
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill('SIGTERM');
    const forceKill = setTimeout(() => server.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(forceKill);
  }
}
