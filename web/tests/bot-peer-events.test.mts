import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
const window = domWindow(new Window({ url: 'http://peer-events.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage', 'location', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile:false, logLevel:'silent', define:{'process.env.NODE_ENV':'"development"'}, plugins:[{ name:'peer-events', resolveId:id=>id.endsWith('virtual:peer-events')?'\0peer-events':undefined, load:id=>id==='\0peer-events'?`
 export { BotEvent, BotMention } from ${JSON.stringify(src + 'components/BotMention.tsx')};
 export { useApp } from ${JSON.stringify(src + 'store.ts')};
 export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';`:undefined }], ssr:{noExternal:true}, build:{ssr:'virtual:peer-events',write:false} });
const chunk=entryChunk(bundle); assert.ok(chunk);
const dir=await mkdtemp(join(tmpdir(),'peer-events-')); const file=join(dir,'test.mjs'); await writeFile(file,chunk.code);
const { BotEvent, BotMention, useApp, createElement:h, act, createRoot }=await import(pathToFileURL(file).href);
const alpha={slug:'alpha',name:'Alpha',mainThreadId:'a',color:'teal',shape:'blob'};
const beta={...alpha,slug:'beta',name:'Beta',mainThreadId:'b'};
const gamma={...alpha,slug:'gamma',name:'Gamma',mainThreadId:'c'};
async function mount(element){
 useApp.setState({bots:{alpha,beta,gamma},historicalBots:{},exchangeBotSlug:null,threadData:{}});
 const host=document.createElement('main');document.body.append(host);const root=createRoot(host);
 await act(async()=>root.render(element));
 return {host,root};
}
async function unmount({host,root}){await act(async()=>root.unmount());host.remove();}
after(async()=>{for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close();await rm(dir,{recursive:true});});
test('a grouped exchange keeps every peer, one focusable mention each',async()=>{
 const ui=await mount(h(BotEvent,{bots:[alpha,beta,gamma],count:3}));
 assert.match(ui.host.textContent,/3 messages with/);
 for(const name of ['Alpha','Beta','Gamma']) assert.match(ui.host.textContent,new RegExp(name));
 const chips=[...ui.host.querySelectorAll('button.bot-mention')] as HTMLElement[];
 assert.equal(chips.length,3);
 assert.deepEqual(chips.map(chip=>chip.getAttribute('aria-label')),['Open exchange with Alpha','Open exchange with Beta','Open exchange with Gamma']);
 for(const chip of chips){
  assert.match(chip.className,/focus-visible:outline-2/);
  assert.match(chip.className,/focus-visible:outline-accent/);
  assert.match(chip.className,/hover:/,'a chip shows a hover state');
 }
 await act(async()=>chips[1].click());
 assert.equal(useApp.getState().exchangeBotSlug,'beta','the clicked peer opens its own exchange');
 await unmount(ui);
});
test('one peer stays a single count button with a visible ring',async()=>{
 const ui=await mount(h(BotEvent,{bots:[alpha],count:1}));
 const action=ui.host.querySelector('button');assert.ok(action);
 assert.equal(action.getAttribute('aria-label'),'Open 1 message with Alpha');
 assert.match(action.textContent,/1 message with Alpha/);
 assert.match(action.className,/min-h-11/);
 assert.match(action.className,/focus-visible:outline-accent/);
 assert.equal(ui.host.querySelectorAll('button.bot-mention').length,0,'a lone peer is not repeated as a mention');
 await act(async()=>action.click());
 assert.equal(useApp.getState().exchangeBotSlug,'alpha');
 await unmount(ui);
});
test('a mention chip is one labelled button with a hover and focus state',async()=>{
 const ui=await mount(h(BotMention,{bot:beta}));
 const chip=ui.host.querySelector('button.bot-mention');assert.ok(chip);
 assert.equal(chip.getAttribute('aria-label'),"Open Beta's chat");
 assert.match(chip.textContent,/Beta/);
 assert.match(chip.className,/focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent/);
 assert.match(chip.className,/hover:bg-hover/);
 await unmount(ui);
});
