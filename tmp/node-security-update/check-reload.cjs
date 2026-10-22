const fs=require('fs');
async function main(){
 const deadline=Date.now()+30_000;
 while(Date.now()<deadline){
  const worker=fs.readFileSync(__dirname+'/worker-retry.stdout.log','utf8'),web=fs.readFileSync(__dirname+'/web-retry.stdout.log','utf8');
  const workerReady=worker.split('\n').filter(line=>line.includes('--- WORKER READY ---'));
  const webReady=web.split('\n').filter(line=>line.includes('Nest application successfully started'));
  if(workerReady.length>=2&&webReady.length>=2){console.log('Backend and worker reloaded successfully after removing sensitive logging');return}
  await new Promise(resolve=>setTimeout(resolve,1000));
 }
 throw Error('Waiting for services to reload');
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
