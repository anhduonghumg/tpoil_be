async function main(){
 for(const [name,url] of [['backend','http://127.0.0.1:3000/api/auth/me'],['frontend','http://127.0.0.1:5173/']]){
  const deadline=Date.now()+25_000;let response;
  while(Date.now()<deadline){try{response=await fetch(url,{signal:AbortSignal.timeout(1500)});if(response.status===200 || (name==='backend' && response.status===401))break}catch{}await new Promise(r=>setTimeout(r,1000))}
  if(response?.status!==200 && !(name==='backend' && response?.status===401))throw Error(name+' is not ready');
  console.log(name+': HTTP '+response.status);
 }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
