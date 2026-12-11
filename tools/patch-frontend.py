#!/usr/bin/env python3
"""Replace the exported board's in-memory schedule/signup store with the shared API.
Usage: patch-frontend.py <exported.html> <output-index.html>
"""
import re, base64, pathlib, sys

API = "https://shenzhen-hiking-board-api.stephenfor2123.workers.dev"

NEW_DS = r'''var Ds=(()=>{const API="__API__";
const TK="shenzhen-hiking-board-tokens";
function tokens(){try{return JSON.parse(localStorage.getItem(TK)||"{}")}catch{return{}}}
function saveToken(kind,id,token){if(!token)return;const t=tokens();t[kind]=t[kind]||{};t[kind][id]=token;try{localStorage.setItem(TK,JSON.stringify(t))}catch{}}
function getToken(kind,id){const t=tokens();return t[kind]&&t[kind][id]}
async function req(path,opts={}){let r;try{r=await fetch(API+path,{...opts,headers:{"Content-Type":"application/json",...(opts.headers||{})}})}catch{throw Error("网络连不上，检查网络后重试")}
let data=null;try{data=await r.json()}catch{}
if(!r.ok)throw Error((data&&data.error)||"请求失败，请重试");return data}
return{
async listBoard(){return req("/api/board")},
async createSchedule(A){const r=await req("/api/schedules",{method:"POST",body:JSON.stringify(A)});saveToken("schedules",r.id,r.deleteToken);return{id:r.id}},
async deleteSchedule(A){return req("/api/schedules/"+A.id,{method:"DELETE",headers:{"X-Delete-Token":getToken("schedules",A.id)||""}})},
async joinSchedule(A){const r=await req("/api/schedules/"+A.scheduleId+"/join",{method:"POST",body:JSON.stringify({nickname:A.nickname,wechat:A.wechat,partySize:A.partySize})});saveToken("signups",r.id,r.deleteToken);return{id:r.id}},
async cancelSignup(A){return req("/api/signups/"+A.id,{method:"DELETE",headers:{"X-Delete-Token":getToken("signups",A.id)||""}})}
}})();'''.replace("__API__", API)

def main():
    src = pathlib.Path(sys.argv[1]).read_text()
    m = re.search(r'<script src="data:application/javascript;base64,([^"]+)"', src)
    if not m:
        raise SystemExit("no base64 script bundle found")
    js = base64.b64decode(m.group(1)).decode("utf-8")
    if API in js:
        raise SystemExit("already patched")
    # locate the in-memory store: var <name>={async listBoard ... cancelSignup ...}};
    lb = js.index("async listBoard")
    start = js.rfind("var ", 0, lb)
    # include preceding counter/array declarations on the same statement run if present
    pre = js.rfind(";", 0, start - 1)
    # walk back over simple var declarations containing an empty array store
    seg_start = start
    chunk = js[max(0, start - 120):start]
    mm = re.search(r'var [A-Za-z_$][\w$]*=1,[A-Za-z_$][\w$]*=1,[A-Za-z_$][\w$]*=\[\];function [A-Za-z_$][\w$]*\([^)]*\)\{[^}]*\}$', chunk)
    if mm:
        seg_start = start - (len(chunk) - mm.start())
    end_marker = js.index("cancelSignup", lb)
    end = js.index("}};", end_marker) + 3
    old = js[seg_start:end]
    assert "createSchedule" in old and "joinSchedule" in old, old[:300]
    js2 = js[:seg_start] + NEW_DS + js[end:]
    # remove any refresh-clears wording from older exports
    js2 = js2.replace(
        "公开版新建的日程和报名名单只在本页显示，刷新后清空。",
        "日程和报名名单会保存下来，朋友打开同一链接就能看到，名单直接挂在日程下面。",
    )
    js2 = js2.replace(
        "新建日程与报名刷新后清空",
        "点加入报名，名单直接挂在日程下面",
    )
    out = src[:m.start(1)] + base64.b64encode(js2.encode()).decode() + src[m.end(1):]
    pathlib.Path(sys.argv[2]).write_text(out)
    print("patched ->", sys.argv[2], len(out), "bytes; store replaced:", len(old), "->", len(NEW_DS))

if __name__ == "__main__":
    main()
