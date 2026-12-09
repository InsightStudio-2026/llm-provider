import assert from 'node:assert/strict';
import { discoverQwenModels, mergeQwenModels, parseDiscoveredModels, validateQwenModel } from '../out/qwen/catalog.js';
import { fetchQwenBalance } from '../out/qwen/accounts.js';
const originalFetch = globalThis.fetch;
let calls = [];
try {
  globalThis.fetch = async (url, init) => {
    calls.push({ url:String(url), headers:init.headers });
    if (String(url).endsWith('/model/info')) return new Response('unavailable',{status:404});
    return Response.json({ data:[{id:'qwen3.8-max',context_length:800000,max_output_tokens:90000},{id:'wan2.7-image'}] });
  };
  const discovered = await discoverQwenModels('https://fixture.example/v1','fixture-key',new AbortController().signal);
  assert.equal(calls.length,2); assert.ok(calls[1].url.endsWith('/models'));
  assert.deepEqual(discovered.map(model=>model.id),['qwen3.8-max']);
  const merged = mergeQwenModels([{id:'qwen3.8-max',maxInputTokens:1000000,imageInput:true}], [{id:'user-model',name:'Keep'}], discovered, {'qwen3.8-max':{name:'My model',maxOutputTokens:10000,hidden:false,extraBody:{temperature:0.4}}});
  assert.equal(merged[0].name,'My model'); assert.equal(merged[0].maxOutputTokens,10000); assert.equal(merged[0].maxInputTokens,800000);
  assert.ok(merged.some(model=>model.id==='user-model'));
  assert.equal(merged[0].imageInput,true);
  assert.equal(parseDiscoveredModels({data:[{model_name:'local',model_info:{max_input_tokens:12000,max_output_tokens:1000,supports_vision:true,mode:'chat'}}]},'info')[0].imageInput,true);
  assert.throws(()=>validateQwenModel({maxInputTokens:-1}),/positive/);
  assert.throws(()=>validateQwenModel({imageInput:'true'}),/boolean/);
  const abort = new AbortController(); abort.abort(); calls=[];
  await assert.rejects(discoverQwenModels('https://fixture.example/v1','fixture-key',abort.signal),{name:'AbortError'}); assert.equal(calls.length,0);
  assert.equal(await fetchQwenBalance('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1','fixture-key'),undefined);
  assert.equal(calls.length,0,'no guessed balance request for Token Plan');
  await assert.rejects(fetchQwenBalance('https://one.example/v1','fixture-key',{url:'https://two.example/balance',amountPath:'balance',currency:'USD'}),/origin/);
  globalThis.fetch = async(url,init)=>{calls.push({url:String(url),headers:init.headers});return Response.json({data:{total_credits:100,total_usage:30}});};
  assert.deepEqual(await fetchQwenBalance('https://openrouter.ai/api/v1','management-fixture'),{amount:70,currency:'USD'});
  assert.equal(calls[0].url,'https://openrouter.ai/api/v1/credits');
  console.log('Qwen discovery/merge/validation/cache metadata and explicit safe balance contracts PASS');
} finally { globalThis.fetch=originalFetch; }
