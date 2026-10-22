// Isolated queue only: no invoice service, no MISA API, no application batch rows.
process.env.DOTENV_CONFIG_QUIET='true';require('dotenv/config');
require('ts-node/register/transpile-only');require('tsconfig-paths/register');
const assert=require('assert/strict'),{randomUUID}=require('crypto');
const {QueueFactory}=require('../../src/infra/queue/queue.factory');
const {createRedisConnection}=require('../../src/infra/redis/redis.connection');
const {RedisSerialExecutor}=require('../../src/infra/queue/redis-serial-executor');
async function main(){
 const name='qa-invoice-'+randomUUID(),conn=createRedisConnection('invoice-qa'),factory=new QueueFactory(conn),queue=factory.getQueue(name);
 let first,second,active=0,maximum=0;const completed=new Set();
 try{
  await queue.setGlobalConcurrency(1);
  const process=async job=>{active++;maximum=Math.max(maximum,active);await new Promise(resolve=>setTimeout(resolve,3));completed.add(job.data.index);active--;return{mock:true}};
  first=factory.createWorker(name,process,{concurrency:3});second=factory.createWorker(name,process,{concurrency:3});
  await queue.addBulk(Array.from({length:100},(_,index)=>({name:'mock-invoice',data:{index},opts:{jobId:'mock-'+index}})));
  const deadline=Date.now()+30000;
  while(completed.size<20){if(Date.now()>deadline)throw Error('Isolated Redis queue timed out');await new Promise(resolve=>setTimeout(resolve,50))}
  await first.close();first=null;
  while(completed.size<100){if(Date.now()>deadline)throw Error('Worker continuation timed out');await new Promise(resolve=>setTimeout(resolve,50))}
  assert.equal(completed.size,100);assert.equal(maximum,1);
  console.log('PASS real Redis: 100 isolated mock jobs, global concurrency 1 across two workers, second worker continues after first closes');
  const serialKey=name+'-serial',serial=new RedisSerialExecutor(conn);let sending=0,maxSending=0;
  const send=async()=>{sending++;maxSending=Math.max(maxSending,sending);await new Promise(resolve=>setTimeout(resolve,5));sending--;return'mock'};
  await Promise.all([serial.run(serialKey,20,send),serial.run(serialKey,20,send)]);assert.equal(maxSending,1);
  await conn.del('serial:'+serialKey+':clock','serial:'+serialKey+':lock');
  console.log('PASS real Redis: shared external-call serialization; no MISA request sent');
 } finally {
  if(first)await first.close();if(second)await second.close();
  await queue.obliterate({force:true});await factory.onModuleDestroy();await conn.quit();
 }
}
main().catch(error=>{console.error(error.message);process.exitCode=1});
