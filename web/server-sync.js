/* GALPADI - SQLite-backed user state: hydrated before page JS loads. */
(function(){
  const prefix = ["galpadi_crop_","galpadi_calendar_activities_","galpadi_activity_","galpadi_deleted_crop_","galpadi_params_","galpadi_control_","galpadi_selected_zone","galpadi_phase","galpadi_last_crop_sync"];
  const permitted = key => prefix.some(p => key.startsWith(p));
  const nativeSet=Storage.prototype.setItem, nativeRemove=Storage.prototype.removeItem;
  let hydrating=true;
  const pending=new Map();
  let timer=null;
  function enqueue(key,val){
    pending.set(key,val);
    clearTimeout(timer);
    timer=setTimeout(flush,250);
  }
  async function flush(){
    const items=[...pending];pending.clear();
    await Promise.all(items.map(async ([k,v])=>{
      try{const r=await fetch('/api/state/'+encodeURIComponent(k),{
        method:v===null?'DELETE':'PUT',headers:{'Content-Type':'application/json'},
        ...(v===null?{}:{body:JSON.stringify({value:v})})
      }); if(!r.ok)throw Error('HTTP '+r.status);
      }catch(e){console.warn('SQLite sync pending',k,e);pending.set(k,v);}
    }));
  }
  Storage.prototype.setItem=function(k,v){
    nativeSet.call(this,k,v);
    if(this===localStorage && !hydrating && permitted(String(k)))enqueue(String(k),String(v));
  };
  Storage.prototype.removeItem=function(k){
    nativeRemove.call(this,k);
    if(this===localStorage && !hydrating && permitted(String(k)))enqueue(String(k),null);
  };
  async function load(){
    try{
      const r=await fetch('/api/state',{cache:'no-store'});
      if(r.status===401){location.replace('login.html');return;}
      if(!r.ok)throw Error('HTTP '+r.status);
      const data=await r.json();
      const state=data.state||{};
      const identity=await fetch('/api/auth/me',{cache:'no-store'}).then(r=>r.ok?r.json():null).catch(()=>null);
      const previous=localStorage.getItem('galpadi_state_owner');
      const user=identity?.username;
      // If this browser changes user, don't leak the previous account's local state.
      if(user && previous && previous!==user){
        for(let i=localStorage.length-1;i>=0;i--){
          const k=localStorage.key(i);
          if(permitted(k))nativeRemove.call(localStorage,k);
        }
      }
      if(user)nativeSet.call(localStorage,'galpadi_state_owner',user);
      // One-time migration from older browser-only versions for the same account.
      if(!Object.keys(state).length && user && (!previous || previous===user)){
        const toMigrate=[];
        for(let i=0;i<localStorage.length;i++){
          const k=localStorage.key(i);
          if(permitted(k))toMigrate.push([k,localStorage.getItem(k)]);
        }
        await Promise.all(toMigrate.map(([k,v])=>fetch('/api/state/'+encodeURIComponent(k),{
          method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:v})
        }).catch(()=>{})));
      }else{
        for(let i=localStorage.length-1;i>=0;i--){
          const k=localStorage.key(i);
          if(permitted(k) && !(k in state))nativeRemove.call(localStorage,k);
        }
        for(const [k,v] of Object.entries(state)){
          if(permitted(k))nativeSet.call(localStorage,k,v);
        }
      }
    }catch(e){ console.warn('Server state unavailable - offline cache only',e); }
    hydrating=false;
    for(const script of document.querySelectorAll('script[data-galpadi-src]')){
      await new Promise(resolve=>{
        const tag=document.createElement('script');
        tag.src=script.dataset.galpadiSrc;
        tag.onload=resolve;tag.onerror=resolve;
        script.replaceWith(tag);
      });
    }
    // Scripts register DOMContentLoaded handlers; trigger once after hydration.
    document.dispatchEvent(new Event('DOMContentLoaded'));
  }
  window.GalpadiServerSync={flush};
  window.addEventListener('pagehide',()=>{if(pending.size)flush();});
  load();
})();
