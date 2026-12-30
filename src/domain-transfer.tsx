import {useEffect,useState} from 'react';
import {api,toError} from './api';
import type {DomainTransferInput,DomainTransferPlan} from '../shared/domain-transfer';

export function DomainTransfer({input,completed,onBusyChange}:{input:DomainTransferInput;onBusyChange:(busy:boolean)=>void;completed:(plan:DomainTransferPlan)=>Promise<void>}){
  const [plan,setPlan]=useState<DomainTransferPlan>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>onBusyChange(busy),[busy,onBusyChange]);
  useEffect(()=>()=>onBusyChange(false),[onBusyChange]);
  async function preview(){
    setBusy(true);setError('');setPlan(undefined);
    try{setPlan(await api<DomainTransferPlan>('/admin/domains/transfer-preview','POST',input));}
    catch(e){setError(toError(e));}finally{setBusy(false);}
  }
  async function transfer(){
    if(!plan||plan.blockers.length)return;
    setBusy(true);setError('');
    try{await api('/admin/domains/transfer','POST',{...input,token:plan.token});await completed(plan);}
    catch(e){setError(toError(e));setPlan(undefined);}finally{setBusy(false);}
  }
  return <section className="domain-transfer" aria-label="Prijenos domene i korisnika">
    <p>Za domenu s povezanim podacima upotrijebite automatski prijenos. Prijenos čuva postojeće postavke domene; ostale izmjene spremite zasebno.</p>
    {!plan&&<button type="button" className="secondary" disabled={busy} onClick={preview}>{busy?'Priprema…':'Automatski promijeni organizaciju korisnicima i domeni'}</button>}
    {plan&&<><h3>Potvrda prijenosa: {plan.name}</h3><p>Iz <strong>{plan.fromName}</strong> u <strong>{plan.toName}</strong>.</p>
      <p>Korisnici: {plan.users.length} · Sandučići: {plan.mailboxes.length} · Aliasi: {plan.aliases} · Pošiljatelji: {plan.senders} · Škole: {plan.schools?.length??0}</p>
      {!!plan.users.length&&<details><summary>Korisnici koji se prenose ({plan.users.length})</summary><ul>{plan.users.map(u=><li key={u.id}>{u.name} — {u.email}{u.role==='admin'?' (administrator organizacije)':''}</li>)}</ul></details>}
      {!!plan.mailboxes.length&&<details><summary>Sandučići koji se prenose ({plan.mailboxes.length})</summary><ul>{plan.mailboxes.map(b=><li key={b.id}>{b.address}</li>)}</ul></details>}
      {!!plan.schools?.length&&<details><summary>Škole koje se prenose ({plan.schools.length})</summary><ul>{plan.schools.map(s=><li key={s.id}>{s.name}</li>)}</ul><p>Veze s e-Maticom i e-Dnevnikom ostaju sačuvane. Nastavnički PIN-ovi se ne mijenjaju.</p></details>}
      <p>Adrese, lozinke, poruke i privitci ostaju sačuvani. Ovlasti unutar prenesene organizacije ostaju iste. Korisnici će se morati ponovno prijaviti.</p>
      {!!plan.blockers.length&&<div className="error" role="alert"><p>Prijenos zahtijeva dodatno uređivanje:</p><ul>{plan.blockers.map(reason=><li key={reason}>{reason}</li>)}</ul></div>}
      <div className="actions"><button type="button" className="primary" disabled={busy||!!plan.blockers.length} onClick={transfer}>{busy?'Prijenos…':'Potvrdi prijenos domene i korisnika'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>setPlan(undefined)}>Odustani od prijenosa</button></div>
    </>}
    {error&&<p className="error" role="alert">{error}</p>}
  </section>;
}
