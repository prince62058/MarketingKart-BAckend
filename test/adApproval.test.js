// Needs its own single-node replica set (transactions) on 127.0.0.1:27187 and never touches any other
// database, so it only runs when AD_APPROVAL_TEST_URI is set explicitly:
//   mongod --dbpath <tmp> --port 27187 --replSet rs0   (then replSetInitiate once)
//   AD_APPROVAL_TEST_URI=mongodb://127.0.0.1:27187/codex_ad_approval_test node --test test/adApproval.test.js
if (!process.env.AD_APPROVAL_TEST_URI) {
  console.log('adApproval.test.js skipped: AD_APPROVAL_TEST_URI is not set');
  return;
}

// Run only against an isolated local replica set. Never reads the application .env.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createRequire } = require('node:module');
const Campaign = require('../src/models/internalCampiagnModel');
const User = require('../src/models/userModel');
const Business = require('../src/models/businessModel');
const Transaction = require('../src/models/transtionModel');
const AdType = require('../src/models/advertisementModel');
const Company = require('../src/models/commpanyModelV2');
const service = require('../src/services/adApprovalService');
let controller, owner, business, adType;
let metaCalls = 0;
let allowMetaBuild = false;
const buildRequests = [];
const response = () => ({ code: 200, status(n) { this.code=n; return this; }, json(b) { this.body=b; return this; } });
before(async () => {
  const uri = process.env.AD_APPROVAL_TEST_URI;
  if (!/^mongodb:\/\/127\.0\.0\.1:27187\/codex_ad_approval_test(?:\?|$)/.test(uri || '')) throw new Error('Explicit isolated local AD_APPROVAL_TEST_URI required');
  // The Meta helpers read the real process env; axios is mocked, so this token never leaves the test.
  process.env.systemUserAccessToken = 'test-token';
  process.env.adAccountId = 'test-account';
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();
  await Promise.all([Campaign.init(), User.init(), Transaction.init(), Business.init(), AdType.init(), Company.init()]);
  owner = await User.create({ name: 'Approval test', wallet: 100000 });
  business = await Business.create({ userId: owner._id, businessName: 'Test only', pageName: 'Test Page', pageId: 'test-page', pageAccessToken: 'test-token' });
  adType = await AdType.create({ advertisementType: 'LEADS' });
  const file = path.resolve(__dirname, '../src/controllers/adsDetailsController.js');
  const realRequire = createRequire(file);
  const mocks = {
    axios: { get: async () => { metaCalls++; throw new Error('Unexpected Meta request before approval'); }, post: async (url, payload) => { metaCalls++; if (!allowMetaBuild) throw new Error('Unexpected Meta request before approval'); buildRequests.push({url,payload}); return {data:{id:`test-${url.split('/').pop()}`}}; } },
    './invoiceController': { generateInvoice: async () => {} },
    './notificationController': { sendNotificationToMultipleTokens: async () => {} },
    '../helpers/appNotificationHelper': {}, '../utils/bucketHelper': {},
    './transtionController': { createTransaction: async (doc, session) => (await Transaction.create([doc], { session }))[0]._id },
  };
  const ctx = { __filename: file, __dirname: path.dirname(file), exports: {}, require: name => mocks[name] || realRequire(name), process: { env: {adAccountId:"test-account", systemUserAccessToken:"test-token"} }, console: { log(){},info(){},warn(){},error(){} }, Buffer, URLSearchParams, setTimeout, clearTimeout };
  vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\naddCreativeImg = async () => ({id: \"test-creative\"}); getFormId = async () => ({leadFormId: \"test-form\"});', ctx, { filename: file });
  controller = ctx.exports;
});
after(async () => { if (mongoose.connection.readyState) await mongoose.disconnect(); });
function payload(key, overrides={}) {
  return { businessId: String(business._id), name: 'Approval test', addTypeId: String(adType._id), transactionId: key,
    facebookBudget: 1000, instaBudget: 0, isFacebookAdEnabled: true, interest: '[{"id":"1","name":"test"}]',
    location: '{"countries":["IN"]}', startDate: Math.floor(Date.now()/1000), endDate: Math.floor(Date.now()/1000)+86400,
    imageVideo: ['https://example.com/test.jpg'], type: 'SingleImage', ...overrides };
}
async function submit(key, overrides={}) { const res=response(); await controller.createAdSetDefineBudgetAndDuration({ user: owner, body: payload(key,overrides) },res); return res; }
test('payment persists pending approval, debits once and makes zero Meta requests', async () => {
  const before = (await User.findById(owner._id)).wallet;
  const result=await submit('wallet_once'); assert.equal(result.code,201,JSON.stringify(result.body));
  const c=await Campaign.findById(result.body.data.campaignId);
  assert.equal(c.approvalStatus,'PENDING'); assert.equal(c.status,'PENDING_APPROVAL'); assert.equal(c.mainAdId,undefined);
  assert.equal((await User.findById(owner._id)).wallet,before-c.chargedAmount);
  const repeat=await submit('wallet_once'); assert.equal(repeat.code,200);
  assert.equal(await Transaction.countDocuments({ adsId:c._id,type:'DEBIT' }),1);
  assert.equal((await User.findById(owner._id)).wallet,before-c.chargedAmount); assert.equal(metaCalls,0);
});
test('rejection refunds full debit once even for concurrent requests; closed reference cannot be reused',async()=>{
  const r=await submit('wallet_reject'); assert.equal(r.code,201);
  const c=await Campaign.findById(r.body.data.campaignId);const before=(await User.findById(owner._id)).wallet;
  const outcomes=await Promise.allSettled([service.rejectCampaign(c._id,owner._id,'Incorrect creative'),service.rejectCampaign(c._id,owner._id,'Duplicate rejection')]);
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  assert.equal((await User.findById(owner._id)).wallet,before+c.chargedAmount);
  assert.equal(await Transaction.countDocuments({adsId:c._id,type:'CREDIT'}),1);
  assert.equal((await Campaign.findById(c._id)).status,'ADMIN_REJECTED');
  assert.equal((await submit('wallet_reject')).code,400);
  await assert.rejects(service.approveCampaign(c._id,owner._id));
});
test('approve and reject race has exactly one winner and consistent funds',async()=>{
  const r=await submit('wallet_race');const id=r.body.data.campaignId;const before=(await User.findById(owner._id)).wallet;
  const outcomes=await Promise.allSettled([service.approveCampaign(id,owner._id),service.rejectCampaign(id,owner._id,'Not suitable')]);
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  const c=await Campaign.findById(id);assert.equal((await User.findById(owner._id)).wallet,before+(c.approvalStatus==='REJECTED'?c.chargedAmount:0));
  assert.equal(metaCalls,0);
});
test('insufficient wallet rolls back the campaign and ledger',async()=>{
  const count=await Campaign.countDocuments();const ledger=await Transaction.countDocuments();
  const r=await submit('wallet_insufficient',{facebookBudget:1e9});assert.equal(r.code,400);
  assert.equal(await Campaign.countDocuments(),count);assert.equal(await Transaction.countDocuments(),ledger);
});
test('payment credit belonging to a different user cannot fund a request',async()=>{
  await Transaction.create({userId:new mongoose.Types.ObjectId(),type:'CREDIT',transactionId:'pay_foreign',amount:10000});
  assert.equal((await submit('pay_foreign')).code,400);assert.equal(await Campaign.countDocuments({submissionKey:'pay_foreign'}),0);
});
test('concurrent duplicate submission never double-debits',async()=>{
  const before=(await User.findById(owner._id)).wallet;
  const results=await Promise.all([submit('wallet_parallel'),submit('wallet_parallel')]);
  assert.ok(results.some(r=>r.code===201));const c=await Campaign.findOne({submissionKey:'wallet_parallel'});
  assert.equal(await Campaign.countDocuments({submissionKey:'wallet_parallel'}),1);
  assert.equal((await User.findById(owner._id)).wallet,before-c.chargedAmount);
});
test('approval queues delivery without another charge and shifts the full paid duration',async()=>{
  const r=await submit('wallet_approve',{startDate:1000,endDate:87400});const before=(await User.findById(owner._id)).wallet;
  await service.approveCampaign(r.body.data.campaignId,owner._id);const c=await Campaign.findById(r.body.data.campaignId).select('+submissionPayload');
  assert.equal(c.deliveryJobState,'QUEUED');assert.equal(c.approvalStatus,'APPROVED');
  assert.ok(c.submissionPayload.startDate>Date.now()/1000);assert.equal(c.submissionPayload.endDate-c.submissionPayload.startDate,86400);
  assert.equal((await User.findById(owner._id)).wallet,before);await assert.rejects(service.approveCampaign(c._id,owner._id));
});
test('delivery rejects unapproved requests and changed Page before any external action',async()=>{
  const calls=[];const deps={api:{post:async(...a)=>calls.push(a)},models:{Business:{findById:()=>({lean:async()=>({pageId:'other'})})}},build:async()=>calls.push('build')};
  await assert.rejects(service.deliverCampaign({approvalStatus:'PENDING'},deps),/approval/);
  await assert.rejects(service.deliverCampaign({approvalStatus:'APPROVED',paymentStatus:'APPROVED',submissionPageId:'old'},deps),/Page changed/);
  assert.equal(calls.length,0);
});
test('Meta objects activate child first and campaign last; no DONE marker on funding failure',async()=>{
  const calls=[];const c={_id:'c',approvalStatus:'APPROVED',paymentStatus:'APPROVED',submissionPageId:'page',mainAdId:'ad',facebookAdSetId:'adset',externalCampiagnId:'ext',location:{countries:['IN']}};
  const deps={api:{get:async()=>({data:{targeting:{geo_locations:{countries:['IN']}}}}),post:async url=>calls.push(url.split('/').pop())},build:async()=>assert.fail('must reuse objects'),models:{Business:{findById:()=>({lean:async()=>({pageId:'page'})})},External:{findById:async()=>({meta_CampaignId:'campaign'})},Campaign:{updateOne:async(_,patch)=>{if(patch.$set.deliveryJobState==='DONE')calls.push('DONE')}}}};
  await service.deliverCampaign(c,deps);assert.deepEqual(calls,['ad','adset','campaign','DONE']);
  calls.length=0;deps.api.post=async()=>{throw new Error('Insufficient funds')};await assert.rejects(service.deliverCampaign(c,deps));assert.equal(calls.length,0);
});

test('approved builder creates only paused Meta objects and never charges a second time',async()=>{
  const c=await Campaign.findOne({submissionKey:'wallet_approve'}).select('+submissionPayload');
  const before=(await User.findById(owner._id)).wallet;const ledger=await Transaction.countDocuments({type:'DEBIT'});
  allowMetaBuild=true;
  try { await controller.buildApprovedCampaign(c._id,c.submissionPayload); } finally { allowMetaBuild=false; }
  assert.equal((await User.findById(owner._id)).wallet,before);assert.equal(await Transaction.countDocuments({type:'DEBIT'}),ledger);
  assert.deepEqual(buildRequests.map(x=>x.payload.status),['PAUSED','PAUSED','PAUSED']);
  const saved=await Campaign.findById(c._id);assert.equal(saved.mainAdId,'test-ads');assert.equal(saved.facebookAdSetId,'test-adsets');assert.equal(saved.approvalStatus,'APPROVED');
});
test('billing retry shifts paused delivery dates but does not extend a campaign already active',async()=>{
  const c={_id:'c',approvalStatus:'APPROVED',paymentStatus:'APPROVED',submissionPageId:'page',mainAdId:'ad',facebookAdSetId:'adset',externalCampiagnId:'ext',location:{countries:['IN']},totalBudget:1000,submissionPayload:{startDate:1000,endDate:87400}};
  let parentStatus='PAUSED';const calls=[];
  const deps={api:{get:async()=>({data:{status:parentStatus,targeting:{geo_locations:{countries:['IN']}}}}),post:async(url,payload)=>calls.push({url,payload})},models:{Business:{findById:()=>({lean:async()=>({pageId:'page'})})},External:{findById:async()=>({meta_CampaignId:'campaign'})},Campaign:{updateOne:async()=>{}}}};
  await service.deliverCampaign(c,deps);
  const schedule=calls.find(x=>x.payload.start_time).payload;
  assert.equal((Date.parse(schedule.end_time)-Date.parse(schedule.start_time))/1000,86400);
  assert.ok(Date.parse(schedule.start_time)>Date.now());
  // Meta refuses a spend_cap under about US$100: a ₹1,000 ad relies on its budget and end date.
  assert.equal(calls.some(x=>x.payload.spend_cap),false);
  parentStatus='ACTIVE';calls.length=0;await service.deliverCampaign(c,deps);
  assert.equal(calls.some(x=>x.payload.start_time),false);
});
test('a large ad gets a campaign spend cap, and a refused cap does not stop delivery',async()=>{
  const c={_id:'c2',approvalStatus:'APPROVED',paymentStatus:'APPROVED',submissionPageId:'page',mainAdId:'ad',facebookAdSetId:'adset',externalCampiagnId:'ext',location:{countries:['IN']},totalBudget:20000};
  const calls=[];
  const deps={api:{get:async()=>({data:{status:'ACTIVE',targeting:{geo_locations:{countries:['IN']}}}}),post:async(url,payload)=>{calls.push({url,payload});if(payload.spend_cap)throw new Error('spend cap refused');}},models:{Business:{findById:()=>({lean:async()=>({pageId:'page'})})},External:{findById:async()=>({meta_CampaignId:'campaign'})},Campaign:{updateOne:async()=>{}}}};
  await service.deliverCampaign(c,deps);
  assert.equal(calls.find(x=>x.payload.spend_cap).payload.spend_cap,2000000);
  assert.deepEqual(calls.filter(x=>x.payload.status==='ACTIVE').map(x=>x.url.split('/').pop()),['ad','adset','campaign']);
});
test('normal users cannot call admin approval and pending delivery controls are blocked',async()=>{
  const {isAdmin}=require('../src/middlewares/authMidd');const res=response();let next=false;
  isAdmin({user:owner},res,()=>{next=true});assert.equal(next,false);assert.equal(res.code,401);
  const {requireDeliveryAccess}=require('../src/middlewares/adCampaignAccess');
  const c=await Campaign.findOne({submissionKey:'wallet_once'});const gate=response();
  await requireDeliveryAccess({body:{internalCampaignId:c._id},query:{},user:owner},gate,()=>{next=true});assert.equal(gate.code,409);assert.equal(next,false);
});
test('Meta city/state/PIN selection is saved and sent to ad set unchanged',async()=>{
  const location={cities:[{key:'1019761',radius:0,distance_unit:'kilometer'}],regions:[{key:'1753'}],zips:[{key:'IN:462023'}]};
  const r=await submit('wallet_meta_keys',{location:JSON.stringify(location),targetArea:'Bhopal (City only) + Madhya Pradesh + 462023'});assert.equal(r.code,201);
  let c=await Campaign.findById(r.body.data.campaignId);assert.deepEqual(c.location,location);assert.match(c.targetArea,/Bhopal/);
  await service.approveCampaign(c._id,owner._id);c=await Campaign.findById(c._id).select('+submissionPayload');
  buildRequests.length=0;allowMetaBuild=true;
  try{await controller.buildApprovedCampaign(c._id,c.submissionPayload)}finally{allowMetaBuild=false}
  assert.deepEqual(JSON.parse(JSON.stringify(buildRequests.find(x=>x.url.endsWith('/adsets')).payload.targeting.geo_locations)),location);
});

// ── Paid requests are built on Meta (paused) before approval ──
test('a paid request is built on Meta, all paused, while it waits: still pending, no second charge',async()=>{
  const r=await submit('wallet_prebuild');assert.equal(r.code,201);
  let c=await Campaign.findById(r.body.data.campaignId).select('+submissionPayload');
  const before=(await User.findById(owner._id)).wallet;const ledger=await Transaction.countDocuments({type:'DEBIT'});
  buildRequests.length=0;allowMetaBuild=true;
  try{assert.equal(await service.prebuildCampaign(c,{build:controller.buildApprovedCampaign}),'DONE')}finally{allowMetaBuild=false}
  assert.deepEqual(buildRequests.map(x=>x.payload.status),['PAUSED','PAUSED','PAUSED']);
  c=await Campaign.findById(c._id);
  assert.equal(c.approvalStatus,'PENDING');assert.equal(c.status,'PENDING_APPROVAL');assert.ok(c.mainAdId);assert.ok(c.facebookAdSetId);
  assert.equal((await User.findById(owner._id)).wallet,before);assert.equal(await Transaction.countDocuments({type:'DEBIT'}),ledger);
  // Nothing more to build the second time round.
  assert.equal(await service.prebuildCampaign(c,{build:async()=>assert.fail('already built')}),'DONE');
});
test('approving a prebuilt request reuses its Meta objects and switches them on, campaign last',async()=>{
  const c0=await Campaign.findOne({submissionKey:'wallet_prebuild'});
  await service.approveCampaign(c0._id,owner._id);
  const c=await Campaign.findById(c0._id).select('+submissionPayload');const calls=[];
  const deps={build:async()=>assert.fail('must not build again'),
    api:{get:async()=>({data:{status:'PAUSED',targeting:{geo_locations:{countries:['IN']}}}}),post:async(url,payload)=>calls.push({id:url.split('/').pop(),payload})},
    models:{Business,External:{findById:async()=>({meta_CampaignId:'test-campaigns'})},Campaign:{updateOne:async()=>{},findById:async()=>c}}};
  await service.deliverCampaign(c,deps);
  assert.deepEqual(calls.filter(x=>x.payload.status==='ACTIVE').map(x=>x.id),[String(c.mainAdId),String(c.facebookAdSetId),'test-campaigns']);
});
test('rejecting a prebuilt request refunds it and deletes its Meta campaign',async()=>{
  const r=await submit('wallet_prebuild_reject');let c=await Campaign.findById(r.body.data.campaignId).select('+submissionPayload');
  allowMetaBuild=true;try{await service.prebuildCampaign(c,{build:controller.buildApprovedCampaign})}finally{allowMetaBuild=false}
  const before=(await User.findById(owner._id)).wallet;
  const axios=require('axios');const realPost=axios.post;const deletes=[];
  axios.post=async(url,payload)=>{deletes.push({url,payload});return {data:{success:true}}};
  try{await service.rejectCampaign(c._id,owner._id,'Wrong creative')}finally{axios.post=realPost}
  c=await Campaign.findById(c._id);
  assert.equal(c.status,'ADMIN_REJECTED');assert.equal((await User.findById(owner._id)).wallet,before+c.chargedAmount);
  assert.equal(deletes.length,1);assert.equal(deletes[0].payload.status,'DELETED');assert.match(deletes[0].url,/test-campaigns$/);
});
test('a half-built request deletes its paused leftover before building again',async()=>{
  const calls=[];const c={_id:new mongoose.Types.ObjectId(),externalCampiagnId:'ext-old'};
  const deps={api:{post:async(url,payload)=>calls.push(['post',url.split('/').pop(),payload.status])},
    models:{External:{findById:async()=>({meta_CampaignId:'old-campaign'})},Campaign:{updateOne:async(_,u)=>{if(u.$unset)calls.push(['unset',Object.keys(u.$unset).sort().join(',')])}}},
    build:async()=>calls.push(['build'])};
  const {prebuildCampaign}=service;
  await prebuildCampaign({...c,approvalStatus:'PENDING',paymentStatus:'APPROVED',businessId:business._id,submissionPageId:'test-page',
    submissionPayload:{startDate:1000,endDate:87400}},{...deps,models:{...deps.models,Business,Campaign:{...deps.models.Campaign,findById:async()=>({mainAdId:'a',facebookAdSetId:'s'})}}});
  assert.deepEqual(calls,[['post','old-campaign','DELETED'],['unset','creativeId,externalCampiagnId,facebookAdSetId,instaAdSetId'],['build']]);
});
test('prebuild stops before any Meta call when the linked Page changed or the request is not pending',async()=>{
  const calls=[];const deps={api:{post:async()=>calls.push('post')},build:async()=>calls.push('build'),models:{Campaign:{updateOne:async()=>calls.push('update')}}};
  await assert.rejects(service.prebuildCampaign({approvalStatus:'PENDING',paymentStatus:'APPROVED',businessId:business._id,submissionPageId:'other-page',submissionPayload:{startDate:1000,endDate:87400}},deps),/Page changed/);
  assert.equal(await service.prebuildCampaign({approvalStatus:'REJECTED',paymentStatus:'APPROVED'},deps),'SKIPPED');
  assert.equal(await service.prebuildCampaign({approvalStatus:'PENDING',paymentStatus:'APPROVED',refundedAt:new Date()},deps),'SKIPPED');
  assert.deepEqual(calls,[]);
});
test('worker: builds the oldest paid request paused, then delivers it once approved, never twice at once',async()=>{
  const External=require('../src/models/ExternalCampaignsModel');
  // Earlier tests leave approved requests queued; this test drives its own.
  await Campaign.updateMany({deliveryJobState:'QUEUED'},{$set:{deliveryJobState:'DONE'}});
  await Campaign.updateMany({approvalStatus:'PENDING'},{$set:{metaPrebuildState:'FAILED'}});
  const r=await submit('wallet_worker');const id=r.body.data.campaignId;
  const calls=[];
  const deps={build:controller.buildApprovedCampaign,models:{Campaign,Business,External},
    api:{get:async()=>({data:{status:'PAUSED',targeting:{geo_locations:{countries:['IN']}}}}),post:async(url,payload)=>{calls.push({id:url.split('/').pop(),payload});return {data:{success:true}}}}};
  allowMetaBuild=true;
  try{await service.workerTick(deps)}finally{allowMetaBuild=false}
  let c=await Campaign.findById(id);
  assert.equal(c.metaPrebuildState,'DONE');assert.ok(c.metaPrebuiltAt);assert.ok(c.mainAdId);
  assert.equal(c.approvalStatus,'PENDING');assert.equal(c.status,'PENDING_APPROVAL');assert.equal(calls.length,0);
  // A second pass has nothing to build.
  await service.workerTick({...deps,build:async()=>assert.fail('built twice')});
  // Approve: the next pass verifies and switches the same objects on.
  await service.approveCampaign(id,owner._id);
  await service.workerTick({...deps,build:async()=>assert.fail('must reuse prebuilt objects')});
  c=await Campaign.findById(id);
  assert.equal(c.deliveryJobState,'DONE');
  assert.deepEqual(calls.filter(x=>x.payload.status==='ACTIVE').map(x=>x.id),[String(c.mainAdId),String(c.facebookAdSetId),'test-campaigns']);
  // An approved request whose paused build is still running is left alone by delivery.
  const r2=await submit('wallet_worker_running');const id2=r2.body.data.campaignId;
  await service.approveCampaign(id2,owner._id);
  await Campaign.updateOne({_id:id2},{$set:{metaPrebuildState:'RUNNING',metaPrebuildLease:new Date(Date.now()+60000)}});
  await service.workerTick({...deps,build:async()=>assert.fail('built while a build is running')});
  assert.equal((await Campaign.findById(id2)).deliveryJobState,'QUEUED');
});
test('worker: a prebuild Meta refuses stays pending with the reason shown to the admin',async()=>{
  await Campaign.updateMany({approvalStatus:'PENDING'},{$set:{metaPrebuildState:'FAILED'}});
  const r=await submit('wallet_worker_fail');const id=r.body.data.campaignId;
  await service.workerTick({build:async()=>{throw new Error('(#100) Invalid image')},models:{Campaign,Business}});
  const c=await Campaign.findById(id);
  assert.equal(c.metaPrebuildState,'FAILED');assert.equal(c.metaCreateError,'(#100) Invalid image');
  assert.equal(c.approvalStatus,'PENDING');assert.equal(c.status,'PENDING_APPROVAL');assert.equal(c.refundedAt,undefined);
});
test('Meta refusals the owner must fix are explained; Build again requeues only a waiting, unbuilt request',async()=>{
  assert.match(service.explainMetaRefusal('Campaign creation failed:This WhatsApp phone number is not linked to your account'),/not connected to its Facebook Page/);
  assert.match(service.explainMetaRefusal('To create posts for Page 1, contact an admin to get permission for Advertiser role or higher.'),/Advertiser access/);
  assert.equal(service.explainMetaRefusal('(#100) Invalid image'),'(#100) Invalid image');
  const c=await Campaign.findOne({submissionKey:'wallet_worker_fail'});
  const again=await service.retryPrebuild(c._id);assert.equal(again.metaPrebuildState,'QUEUED');assert.equal(again.metaPrebuildAttempts,0);
  const built=await Campaign.findOne({submissionKey:'wallet_prebuild'});
  await assert.rejects(service.retryPrebuild(built._id),/not on Meta yet/);
});
