require('dotenv').config({quiet:true});
const {PrismaClient}=require('@prisma/client'),Redis=require('ioredis'),bcrypt=require('bcrypt'),zlib=require('zlib'),assert=require('assert/strict');
const prisma=new PrismaClient(),redis=new Redis(process.env.REDIS_URL,{connectTimeout:5000,maxRetriesPerRequest:1,lazyConnect:true});
async function main(){
 await prisma.$connect();await redis.connect();assert.equal(await redis.ping(),'PONG');
 const hash=await bcrypt.hash('runtime-security-update-check',4);assert.equal(await bcrypt.compare('runtime-security-update-check',hash),true);
 const value=Buffer.from('node-runtime-security-update');assert.deepEqual(zlib.brotliDecompressSync(zlib.brotliCompressSync(value)),value);
 const [processing,pending,invoices,issuance]=await Promise.all([
  prisma.backgroundJobRun.count({where:{status:'PROCESSING'}}),prisma.backgroundJobRun.count({where:{status:'PENDING'}}),
  prisma.salesInvoice.count({where:{status:'PENDING_ISSUE'}}),
  prisma.salesInvoiceIssuance.count({where:{status:'STARTED',finishedAt:null,startedAt:{gte:new Date(Date.now()-10*60_000)}}})]);
 let cursor='0',active=0;do{const [next,keys]=await redis.scan(cursor,'MATCH','bull:*:active','COUNT',100);cursor=next;for(const key of keys)active+=await redis.llen(key)}while(cursor!=='0');
 const result={node:process.version,openssl:process.versions.openssl,prisma:'connected',redis:'PONG',bcrypt:'OK',brotli:'OK',jobs:{processing,pending,redisActive:active},invoices:{pendingIssue:invoices,recentIssuanceStarted:issuance}};
 console.log(JSON.stringify(result,null,2));require('fs').writeFileSync(__dirname+'/runtime-check.json',JSON.stringify(result,null,2));
}
main().catch(e=>{console.error(e.code||e.name);process.exitCode=1}).finally(async()=>{await prisma.$disconnect();redis.disconnect()});
