"""Isolated browser smoke-test server. Never connects to any external service."""
import json
import sys
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import serve
import sms_proxy

jobs = {}
session = "test_session_" + "x" * 24
def invoke(route, data=None):
    if route == "store/config":
        return 200, {"configured":True,"channels":[{"id":"channel1","name":"渠道一","enabled":True},{"id":"channel2","name":"渠道二","enabled":True,"default_country":187,"countries":[{"id":187,"name":"美国"},{"id":16,"name":"英国"}]}],
                     "poll_seconds":2,"rotate_seconds":1,"max_attempts":3,"maintenance":False,"default_channel":"channel1"},0
    try:
        sms_proxy.validate_payload(route, data)
    except ValueError as error:
        return 422, {"detail":str(error)},0
    if data["card"] not in ("TEST_CARD", "NEW_CARD", "TIMEOUT_CARD"):
        return 409, {"detail":"测试卡密无效"},0
    if route == "rebind/lookup":
        return 200, {"phones":[{"phone":"12025550148","expires_at":int(time.time())+1200,"usable":True}],
                     "secondary_sms_supported":True},0
    kind = "rebind" if route.startswith("rebind/") else "store"
    key = data["card"]
    existing = jobs.get(key)
    if route.endswith("start") or route.endswith("rotate"):
        if not existing:
            country=data.get("country",187)
            jobs[key] = {"attempt":1,"queries":0,"channel":data.get("channel","channel1"),"country":country,"phone":data.get("phone","447700900123" if country==16 else "12025550148")}
        elif route.endswith("rotate"):
            if data.get("expectedAttempt") != existing["attempt"]:
                return 409, {"detail":"先恢复最新状态"},0
            existing.update(attempt=existing["attempt"]+1,queries=0,phone="12025550149",channel=data.get("channel","channel1"),country=data.get("country",existing["country"]))
        job = jobs[key]
        if key == "TIMEOUT_CARD" and not existing:
            return 504, {"detail":"结果待确认，请恢复查询","uncertain":True},0
        return 200, {"session":session,"phone":job["phone"],"attempt":job["attempt"],"status":"active" if kind=="store" else "wait",
                     "channel":job["channel"],"country":job["country"],"canChange":kind=="store","switchInSeconds":1,"pollAfter":2,"consumed":False,"terminal":False},0
    if not existing:
        return 409, {"detail":"不存在任务"},0
    existing["queries"] += 1
    complete = existing["queries"] >= (2 if kind == "rebind" or key == "TIMEOUT_CARD" else 4)
    return 200, {"session":session,"attempt":existing["attempt"],"phone":existing["phone"],"code":"654321" if complete else "",
                 "status":"ok" if complete else "active","consumed":complete,"terminal":complete,
                 "canChange":not complete and kind=="store","channel":existing["channel"],"country":existing["country"],"pollAfter":2},0

serve.sms_proxy.call = invoke
def snapshot(key):
    now=int(time.time()*1000)
    if key=="activity":
        return 200, {"mode":"live","generated":now,"items":[]}
    return 200, {"mode":"live","generated":now,"window":key,"all":0,"total":0,"latest":None,"span":3600,
                 "series":[{"start":now-3600000,"end":now,"count":0}]}
serve.snapshot = snapshot
if __name__=="__main__":
    with serve.ThreadingHTTPServer(("127.0.0.1",8787),serve.Dashboard) as server:
        server.container_mode=False
        print("Mock only http://127.0.0.1:8787/",flush=True)
        server.serve_forever()
