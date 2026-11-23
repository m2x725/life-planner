'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

test('跨进程建档、今日结算、重复提交、日期归属及回滚', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'life-plan-test-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  function run(script,args=[],input) {
    return spawnSync(process.execPath,[path.join(__dirname,'../bin',script),...args],{
      input: input && JSON.stringify(input),encoding:'utf8',env:{...process.env,PLANNER_DATA_DIR:dir}});
  }
  function read(r) { assert.equal(r.status,0,r.stderr); return JSON.parse(r.stdout); }
  const state = () => read(run('planner.js',['state']));
  const submit = d => run('chat.js',[],d);
  const s = state();
  const init = {op:'intake',source:'setup',basis:'测试目标',priority:'habit',settingsVersion:s.settings.version,
    settings:{sleep_minutes:480,wake_time:'07:30',life_reserve_minutes:180},
    items:[{type:'task',fields:{title:'报告',remaining_minutes:1200}},{type:'task',fields:{title:'演示',remaining_minutes:600}}]};
  read(submit(init)); assert.equal(read(submit(init)).alreadyRecorded,true);
  const t0 = state().tasks[0];
  const d = {op:'finish',source:'report-outline',task:t0.id,version:t0.version,date:s.plan.today,minutes:180,basis:'完成初稿',uncertainty:'剩余待校对'};
  assert.equal(read(submit(d)).result.remainingMinutes,1020);
  assert.equal(read(submit(d)).alreadyRecorded,true);
  assert.notEqual(submit({...d,source:'stale'}).status,0);
  let now = state(); assert.equal(now.tasks.length,2); assert.equal(now.workCredits.length,1);
  assert.equal(now.plan.tasks.find(x=>x.id===t0.id).todayCredit,180);
  assert.equal(now.tasks.reduce((n,v)=>n+v.remaining_minutes,0),1620);
  read(submit({...d,source:'earlier',date:null,version:now.tasks.find(x=>x.id===t0.id).version,minutes:60}));
  now = state(); assert.equal(now.plan.tasks.find(x=>x.id===t0.id).todayCredit,180);
  assert.equal(now.plan.tasks.find(x=>x.id===t0.id).credited,240);
  const bad = {...init,source:'bad-batch',settings:undefined,items:[init.items[0],{type:'unknown'}]};
  assert.notEqual(submit(bad).status,0); assert.equal(state().tasks.length,2);
});
