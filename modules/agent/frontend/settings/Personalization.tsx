import { intlLocale, isImeComposing } from "@talyx/sdk";
import { t } from "../i18n";
import { useEffect, useMemo, useState } from "react";
import { TxAlert, TxButton, TxDialog, TxIcon, TxIconButton, TxInput, TxRow, TxSegmented, TxSettingsGroup, TxSettingsNote, TxSettingsPage, TxTextarea, type ModuleContext } from "@talyx/sdk";
import { AgentClient } from "../data/client";
import type { AgentMemory } from "../data/types";
import { settingsScope } from "./DefaultsPage";
import { errorText } from "./shared";

function isUnsupportedError(reason: unknown): boolean {
  return Boolean(reason && typeof reason === "object" && (reason as { code?: unknown }).code === "unsupported");
}

const sourceLabels: Record<string, string> = {
  user: t("Added by you"),
  inference: t("From chat"),
  assistant: t("From chat"),
  conversation: t("From chat"),
  bot: t("From bot"),
};

export function Personalization({ctx}:{ctx:ModuleContext}) {
  const client = useMemo(()=>new AgentClient(ctx),[ctx]), scope = settingsScope(ctx);
  const [text,setText] = useState(""), [saved,setSaved] = useState<string|null>(null), [notes,setNotes] = useState<AgentMemory[]|null>(null), [notesLoading,setNotesLoading] = useState(true);
  const [editing,setEditing] = useState<string|null>(null), [body,setBody] = useState(""), [error,setError] = useState("");
  const [remove,setRemove] = useState<AgentMemory[] | null>(null);
  const readNotes = async () => {
    try {
      const all:AgentMemory[] = [];
      let offset:number|null = 0;
      while(offset!==null){const page=await client.memoryList({status:"active",offset});all.push(...page.items);offset=page.nextOffset;}
      setNotes(all);
    } finally {
      setNotesLoading(false);
    }
  };
  const run = (value:Promise<unknown>) => {setError("");void value.catch(e=>setError(errorText(e)));};
  useEffect(()=>{setNotesLoading(true);run(client.settings<string>("instructions",{scope}).then(v=>{setSaved(v);setText(v);}));run(readNotes());},[client,scope]);
  const list = (title:string, items:AgentMemory[]|null, empty:string) =>
    items === null && !notesLoading ? null : <TxSettingsGroup title={title} action={items && items.length>0 && <TxButton size="sm" variant="quiet" onClick={()=>setRemove(items)}>{t("Delete all…")}</TxButton>}>
    {items === null ? <TxSettingsNote>{t("Loading…")}</TxSettingsNote>
      : items.length === 0 ? <TxSettingsNote>{empty}</TxSettingsNote>
      : items.map(note=><div key={note.id} className="sm-note">{editing===note.id
      ? <TxTextarea rows={2} autoFocus className="sm-note-edit" value={body} onChange={e=>setBody(e.target.value)}
          onBlur={()=>{setEditing(null);if(body!==note.body)run(client.memoryEdit(note.id,note.revision,body).then(readNotes));}}/>
      : <div className="sm-note-copy"><span className="sm-note-text">{note.body}</span><span className="sm-note-from">{sourceLabels[note.sourceKind] ?? note.sourceKind} · {new Date(note.createdAt*1000).toLocaleDateString(intlLocale())}</span></div>}
      <TxIconButton size="sm" icon="edit" label={t("Edit")} onClick={()=>{setEditing(note.id);setBody(note.body);}}/>
      <TxIconButton size="sm" icon="trash" label={t("Delete")} onClick={()=>setRemove([note])}/></div>)}</TxSettingsGroup>;
  const currentId = ctx.workspace.identity.get()?.workspaceId;
  const [workspace,setWorkspace] = useState<string|null>(null);
  useEffect(()=>{let live=true;
    if(currentId)run(ctx.actions.call<{workspaceId:string;name:string|null}[]>("platform.workspace.list_open",{}).then(rows=>{
      if(live)setWorkspace(rows.find(row=>row.workspaceId===currentId)?.name ?? null);
    }));
    return ()=>{live=false;};
  },[ctx,currentId]);
  const instructions = scope==="workspace" ? workspace ? t("Instructions for {workspace}", { workspace }) : t("Instructions for this workspace") : t("Instructions");
  return <TxSettingsPage>{error&&<TxAlert title={t("Personalization could not be saved")}>{error}</TxAlert>}
    <section className="tx-settings-group"><header className="tx-settings-group-head"><div className="tx-settings-group-copy"><h4 className="tx-settings-group-title">{instructions}</h4></div></header>
      <TxTextarea rows={8} className="sm-instructions" aria-label={instructions} disabled={saved===null} value={text}
        onChange={e=>setText(e.target.value)} onBlur={()=>{if(text!==saved)run(client.settings<string>("instructions",{scope,text}).then(setSaved));}}/></section>
    {scope==="global"&&list(t("About you"),notes ? notes.filter(n=>n.workspaceId===null) : null,t("No global memories yet. Preferences you share in chats will appear here."))}
    {list(scope==="workspace"?t("Remembered in this workspace"):t("This workspace")+(workspace?" · "+workspace:""),notes ? notes.filter(n=>n.workspaceId!==null) : null,t("No workspace memories yet."))}
    <TxDialog open={remove!==null} onOpenChange={v=>{if(!v)setRemove(null);}} title={remove?.length === 1 ? t("Delete this memory?") : t("Delete these memories?")} footer={<>
      <TxButton onClick={()=>setRemove(null)}>{t("Cancel")}</TxButton><TxButton variant="primary" onClick={()=>{const rows=remove??[];setRemove(null);
        run((async()=>{try{for(const n of rows)await client.memoryEdit(n.id,n.revision,n.body,true);}finally{await readNotes();}})());}}>{t("Delete")}</TxButton></>}/>
  </TxSettingsPage>;
}

type Folder = {id:string; path:string; writable:boolean};
type Folders = {folders:Folder[];workspaceFolder:string|null;workspaceName?:string|null};
export function Knowledge({ctx}:{ctx:ModuleContext}) {
  const client=useMemo(()=>new AgentClient(ctx),[ctx]);
  const [data,setData]=useState<Folders>({folders:[],workspaceFolder:null,workspaceName:null}),[loaded,setLoaded]=useState(false),[adding,setAdding]=useState(false),[path,setPath]=useState(""),[error,setError]=useState("");
  const [dialogError,setDialogError]=useState(""),[browsing,setBrowsing]=useState(false),[pickerUnsupported,setPickerUnsupported]=useState(false);
  const request=(op:string,args={})=>client.settings<Folders>(op,args).then(v=>{setData(v);setLoaded(true);setError("");}).catch(e=>{setLoaded(true);setError(errorText(e));});
  useEffect(()=>{void request("folders");},[client]);
  const canPick = Boolean(ctx.platform?.files?.canPickPath) && !pickerUnsupported;
  const submit = () => {
    const trimmed = path.trim();
    if (!trimmed) return;
    setAdding(false);
    void request("bind_folder",{path:trimmed,writable:false});
  };
  const browse = async () => {
    if (!canPick || browsing) return;
    setBrowsing(true); setDialogError("");
    try {
      const picked = await ctx.platform.files.pickPath({
        mode: "folder",
        title: t("Select folder"),
        initialDir: path.trim() || undefined,
      });
      if (picked) setPath(picked);
    } catch (reason) {
      if (isUnsupportedError(reason)) setPickerUnsupported(true);
      else setDialogError(errorText(reason));
    } finally {
      setBrowsing(false);
    }
  };
  return <TxSettingsPage>{error&&<TxAlert title={t("Knowledge folders")}>{error}</TxAlert>}
    <TxSettingsGroup title={t("Folders")} action={<TxButton size="sm" variant="primary" onClick={()=>{setPath("");setDialogError("");setAdding(true);}}><TxIcon name="plus"/>{t("Add folder")}</TxButton>}>
      {!loaded ? <TxSettingsNote>{t("Loading…")}</TxSettingsNote>
        : data.folders.length === 0 ? <TxSettingsNote>{t("No folders added yet.")}</TxSettingsNote>
        : data.folders.map(f=><TxRow key={f.id} icon="folder" title={<span className="sm-path">{f.path}</span>}>
        <div className="sm-control"><TxSegmented label={t("{path} access", { path: f.path })} size="sm" value={f.writable?"write":"read"}
          onChange={v=>void request("folder_access",{id:f.id,writable:v==="write"})} options={[{value:"read",label:t("Read only")},{value:"write",label:t("Read and write")}]}/>
          <TxIconButton size="sm" icon="trash" label={t("Remove {path}", { path: f.path })} onClick={()=>void request("unbind_folder",{id:f.id})}/></div></TxRow>)}</TxSettingsGroup>
    {data.workspaceFolder && <TxSettingsGroup title={t("This workspace")}><TxRow icon="folder" title={<span className="sm-path" title={data.workspaceFolder}>{data.workspaceName || t("Workspace folder")}</span>} detail={t("Read and write")}>
      <TxButton size="sm" onClick={()=>void request("open_folder")}>{t("Open")}</TxButton></TxRow></TxSettingsGroup>}
    <TxDialog open={adding} onOpenChange={next=>{setAdding(next);if(!next)setDialogError("");}} title={t("Add folder")} footer={<>
      <TxButton onClick={()=>setAdding(false)}>{t("Cancel")}</TxButton><TxButton variant="primary" disabled={!path.trim() || browsing} onClick={submit}>{t("Add folder")}</TxButton></>}>
      <div className="sm-dialog-body">
        <div className="sm-path-row">
          <TxInput aria-label={t("Folder path")} autoFocus value={path} disabled={browsing} onChange={e=>setPath(e.target.value)} placeholder={t("Folder path")}
            onKeyDown={e=>{if(!isImeComposing(e)&&e.key==="Enter"&&!browsing&&path.trim())submit();}}/>
          {canPick && <TxButton size="sm" disabled={browsing} onClick={()=>void browse()}><TxIcon name="folder"/>{t("Browse…")}</TxButton>}
        </div>
        {!canPick && <p className="tx-hint">{t("Enter the full folder path directly in browser mode.")}</p>}
        {dialogError && <p className="tx-error" role="alert">{dialogError}</p>}
      </div>
    </TxDialog>
  </TxSettingsPage>;
}
