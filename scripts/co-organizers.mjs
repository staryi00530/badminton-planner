import { expect } from 'playwright/test';
import assert from 'node:assert/strict';
export async function verifyCo(newContext, baseUrl) {
  const key = 'privateOrganizerRoom';
  const db = {
    board: {
      v: 1,
      revision: 0,
      confirmed: true,
      p: Array.from({ length: 24 }, (_, i) => ['Test' + i, 'M']),
      ids: Array.from({ length: 24 }, (_, i) => 'id' + i),
      cfg: { g: 15, c: 2 },
      slots: Array.from({ length: 3 }, (_, i) => ({
        s: i + 1,
        c: [
          [
            [0, 1],
            [2, 3],
          ],
          [
            [4, 5],
            [6, 7],
          ],
        ].map((c) => c.map((t) => t.map((n) => n + 8 * i))),
        sit: Array.from({ length: 24 }, (_, j) => j).filter((j) => Math.floor(j / 8) !== i),
      })),
      runtime: {
        live: [
          { slot: 1, court: 0, displayCourt: 0 },
          { slot: 1, court: 1, displayCourt: 1 },
        ],
        completed: [],
      },
    },
  };
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const clicks = [];
  const errors = [];
  const device = async (width, url, locked = false) => {
    const context = await newContext(width);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    await page.addInitScript((locked) => {
      Object.defineProperty(window, 'ADMIN_PIN', { configurable: true, get: () => locked ? '1234' : null, set: () => {} });
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            window.invite = text;
          },
        },
      });
    }, locked);
    await page.exposeFunction('read', (id) => db[id]);
    await page.exposeFunction('barrier', async (action) => {
      clicks.push(action);
      if (clicks.length === 2) release();
      await gate;
    });
    await page.exposeFunction('write', (id, prev, next) => {
      if (JSON.stringify(db[id] ?? null) !== JSON.stringify(prev)) return false;
      db[id] = next;
      return true;
    });
    await page.route('**/src/firebase.ts*', (route) =>
      route.fulfill({
        contentType: 'application/javascript',
        body: `
 import {applySharedAction,commitSharedSnapshot} from '${baseUrl}src/utils/sharedSession.ts'
 export const isFirebaseConfigured=()=>true,loadWinLoss=async()=>({}),saveWinLoss=async()=>{},updateShare=async()=>{},subscribeShareConnection=()=>()=>{}
 export async function createShare(data){await window.write('${key}',null,data);return '${key}'}
 export async function fetchShare(id){return {status:'ok',data:await window.read(id)}}
 export function subscribeShare(id,cb){
 let prev='',stopped=false
 const timer=setInterval(async()=>{const data=await window.read(id);if(!stopped&&prev!==JSON.stringify(data)){prev=JSON.stringify(data);cb(data)}},40)
 return ()=>{stopped=true;clearInterval(timer)}
 }
 export const watchRoom=subscribeShare
 async function transaction(id,fn,action){
 let first=true
 for(let i=0;i<10;i++){
 const before=await window.read(id)
 if(first&&action){first=false;await window.barrier(action)}
 const next=fn(before)
 if(!next)throw Error('blocked action')
 if(await window.write(id,before,next))return next
 }
 throw Error('transaction failed')
 }
 export const transactRoom=(id,session,fn)=>transaction(id,fn).then(()=>true)
 export const commitShare=(id,revision,payload)=>transaction(id,d=>commitSharedSnapshot(d,revision,payload))
 export const performShareAction=(id,a)=>transaction(id,d=>applySharedAction(d,a),a)
 `,
      }),
    );
    await page.goto(url);
    await expect(page.getByText('Shared session saved', { exact: true })).toBeVisible();
    return page;
  };
  const a = await device(1280, baseUrl + '?share=board');
  await a.locator('summary').filter({ hasText: 'Co-organizers' }).click();
  await a.getByLabel('Organizer name').fill('Alex');
  await a.getByText('Start co-organizer mode', { exact: true }).click();
  await a.getByText('Copy private invite', { exact: true }).click();
  const invite = await a.evaluate(() => window.invite);
  assert.ok(invite?.includes('#co='));
  const b = await device(390, invite);
  await b.getByLabel('Organizer name').fill('Sam');
  await b.getByText('Join as co-organizer', { exact: true }).click();
  for (const p of [a, b]) {
    await expect(p.locator('summary').filter({ hasText: 'Co-organizers' })).toContainText('Alex, Sam');
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(new URL(p.url()).hash, '');
  }
  const weight = (p) => p.locator('input[aria-label$=" weight"]').first();
  await a.getByRole('region', { name: 'Game quality' }).locator('summary').first().click();
  await weight(a).fill('67');
  await a.getByText('Publish my settings', { exact: true }).click();
  await expect(weight(b)).toHaveValue('67');
  assert.ok(!JSON.stringify(db[key]).includes('qualityWeights'));
  const reshuffle = (p) => p.getByRole('button', { name: /Reshuffle onwards/ }).first();
  await reshuffle(a).click();
  await expect(a.getByRole('dialog')).toBeVisible();
  const status = b.locator('summary').filter({ hasText: 'Co-organizers' });
  await expect(status).toContainText('Alex is reshuffling');
  if (await reshuffle(b).isVisible()) await reshuffle(b).click();
  await expect(b.getByRole('dialog')).toHaveCount(0);
  assert.equal(db[key].members[db[key].lock.owner].name, 'Alex');
  await a.getByRole('dialog').getByText('Cancel').click();
  await expect(status).not.toContainText('Alex is reshuffling');
  const finish = (p, n) =>
    p
      .getByRole('region', { name: 'Court ' + n, exact: true })
      .getByRole('button', { name: 'Finish game' })
      .click();
  await Promise.all([finish(a, 1), finish(b, 2)]);
  for (const p of [a, b]) {
    await expect(p.getByRole('button', { name: 'Past games (2)', exact: true })).toBeVisible();
    await expect(p.getByText(/Alex · Finished Court 1/)).toHaveCount(1);
    await expect(p.getByText(/Sam · Finished Court 2/)).toHaveCount(1);
  }
  assert.equal(clicks.length, 2);
  assert.ok(clicks.every((c) => c.concurrentFinish && c.expectedNextGameId === clicks[0].expectedNextGameId));
  assert.deepEqual(
    db.board.runtime.live.map((g) => [g.slot, g.court]),
    [
      [2, 0],
      [2, 1],
    ],
  );
  const rows = (page) => page.getByRole('region', { name: 'Court rows' }).textContent();
  assert.equal(await rows(a), await rows(b));
  assert.ok((await rows(a)).includes('Test16'));
  assert.equal(db.board.revision, 2);
  assert.ok(!JSON.stringify(db.board).includes('Alex'));
  const otherCourt = db.board.runtime.live.find(game => game.displayCourt === 1);
  db.board.slots[2].c[0][0][0] = db.board.slots[otherCourt.slot - 1].c[otherCourt.court][0][0];
  const locked = await device(390, baseUrl + '?share=board', true);
  await expect(locked.getByTitle('Click to unlock score entry')).toBeVisible();
  await expect(locked.getByRole('list', { name: 'After Finish by court' }))
    .toContainText('Court 1: slot 3, scheduled court 2');
  await finish(locked, 1);
  await expect(locked.getByRole('button', { name: 'Past games (3)', exact: true })).toBeVisible();
  assert.deepEqual(db.board.runtime.live.map(g => [g.slot, g.court]), [[otherCourt.slot, otherCourt.court], [3, 1]]);
  const blocked = db.board.slots[2].c[0].flat();
  await finish(locked, 1);
  await expect(locked.getByRole('button', { name: 'Past games (4)', exact: true })).toBeVisible();
  assert.deepEqual(db.board.runtime.live.map(g => [g.slot, g.court]), [[otherCourt.slot, otherCourt.court], [3, 0]]);
  assert.notDeepEqual(db.board.slots[2].c[0].flat(), blocked);
  const liveNames = db.board.runtime.live.flatMap(g => db.board.slots[g.slot - 1].c[g.court].flat());
  assert.equal(new Set(liveNames).size, 8);
  assert.deepEqual(errors, []);
  for (const p of [a, b, locked]) await p.context().close();
  console.log('PASS: concurrent organizers, locked Finish and automatic queue repair');
}
