import { id,hash,newTeam } from './store.js';
import {requireThat,text,mergeLines} from './domain.js';
import {deckSlots} from './deck.js';
export const ideaImageKey=(wsId,key)=>`idea-image:${wsId}:${key}`;
export function ideaById(ws,ideaId){for(const team of Object.values(ws.teams)){const idea=team.ideas?.find(i=>i.id===ideaId);if(idea)return {team,idea};}return null;}
export function markIdeaDraft(team){
  if(!team.pendingDiscussion){team.publishedDiscussion=structuredClone(team.discussion);team.publishedImageKey=team.image?hash(team.image.base64):null;}
  team.pendingDiscussion=true;
}
export function patchDiscussion(team,p){
  for(const [key,max] of Object.entries({transcript:100000,headline:100,who:40,what:40,how:120,points:5000,keywords:500,pressRelease:3000,evaluation:3000}))if(p[key]!==undefined)team.discussion[key]=key==='transcript'&&p.transcriptBase!==undefined?[...mergeLines(p.transcriptBase,text(p[key],max),team.discussion[key])].slice(-max).join(''):text(p[key],max);
  if(p.features!==undefined){requireThat(Array.isArray(p.features)&&p.features.length<=3,'特長は３つまでです');team.discussion.features=p.features.map((v,i)=>{if(Array.isArray(p.featuresBase)&&v===p.featuresBase[i])return team.discussion.features?.[i]||'';const line=text(v,200);requireThat(!/[\r\n]/.test(line),'特長は１行ずつです');return line;});}
}
// A deck is worth keeping when it has cards, discussion text or an image.
export function hasDeckContent(team){return !!(team.deck.length || team.image || ['headline','what','who','how','pressRelease','points','evaluation'].some(k=>team.discussion[k]?.trim()) || team.discussion.features?.some(Boolean));}
export function saveIdea(store,ws,team,p={}){
  patchDiscussion(team,p);
  const title=team.discussion.headline || team.discussion.what || 'アイデア '+((team.ideas?.length || 0)+1);
  requireThat(team.deck.length || Object.values(team.discussion).some(v=>typeof v==='string'&&v.trim()) || team.image,'記録する内容を入力してください');
  team.ideas ||= [];
  let idea=team.ideas.find(i=>i.id===team.activeIdeaId);
  requireThat(idea || team.ideas.length<100,'保存できる企画はチームごとに100件までです');
  const now=new Date().toISOString();
  if(!idea){idea={id:id(),createdAt:now,revision:0};team.ideas.push(idea);}
  const cards=team.deck.map(cardId=>team.nodes.find(n=>n.id===cardId)||team.restoredCards?.find(n=>n.id===cardId)).filter(Boolean).map(({id,text,group})=>({id,text,group}));
  let image=null;
  if(team.image){const key=hash(team.image.base64);store.put('kv',ideaImageKey(ws.id,key),team.image);image={key,width:team.image.width,height:team.image.height};}
  // The name given to the deck in ③ (empty: "デッキ＃n").
  if(team.deckName!==undefined)idea.name=team.deckName;
  Object.assign(idea,{title,updatedAt:now,revision:idea.revision+1,deck:[...team.deck],deckSlots:deckSlots(team),cards,discussion:(({transcript,rounds,...rest})=>structuredClone(rest))(team.discussion),image});
  team.activeIdeaId=idea.id;team.pendingDiscussion=false;team.publishedDiscussion=structuredClone(team.discussion);team.publishedImageKey=image?.key || null;
  return idea;
}
export function clearIdea(store,ws,team,p={}){
  patchDiscussion(team,p);
  if(hasDeckContent(team))saveIdea(store,ws,team);
  // The ① voice log belongs to the team, not to one deck: it stays.
  const transcript=team.discussion.transcript;
  team.deck=[];team.deckSlots=Array(5).fill(null);team.discussion={...newTeam('').discussion,transcript};team.image=null;team.activeIdeaId=null;team.restoredCards=[];team.pendingDiscussion=false;delete team.deckName;
}
export function restoreIdea(store,ws,team,idea){
  if(team.activeIdeaId!==idea.id && hasDeckContent(team)) saveIdea(store,ws,team);
  team.deck=[...idea.deck];team.deckSlots=[...idea.deckSlots];team.restoredCards=structuredClone(idea.cards);team.discussion={...newTeam('').discussion,...structuredClone(idea.discussion),transcript:team.discussion.transcript};team.activeIdeaId=idea.id;team.deckName=idea.name||'';
  team.image=idea.image?store.get('kv',ideaImageKey(ws.id,idea.image.key)) || null:null;
  team.pendingDiscussion=false;
}
