"""Read-only, redacted extraction of the archived evidence for stages 1–3."""
import base64
import collections
import hashlib
import json
from datetime import datetime
from pathlib import Path

if not __debug__:
    raise RuntimeError("Assertions must be enabled")
scenario = json.loads(Path(__file__).with_name("scenario.json").read_bytes())
home = Path.home()
archive = home / ".codex/agent-workflow-evidence/project-task-templates-stages1-3-20261203"
proofs = archive / "proofs/stage2"
run = "01a2219a-77fd-70c4-94dd-0199f98639e4"
runtime = home / "Library/Application Support/agent-workflow/templates-stage2-compat-finalization"
history = (proofs / "histories" / f"{run}.json").read_bytes()
terminal = json.loads((proofs / "terminal-proof.json").read_bytes())
assert hashlib.sha256(history).hexdigest() == terminal["historySha256"]
events = {e["eventId"]: e for e in json.loads(history)["events"]}
assert len(events) == terminal["finalEventCount"]


def attrs(event):
    return next(value for key, value in event.items() if key.endswith("Attributes"))


def decode(container):
    return [json.loads(base64.b64decode(p["data"])) for p in container["payloads"]]


def artifact(ref, size=True):
    sha = ref["sha256"]
    data = (runtime / "artifacts" / sha).read_bytes()
    assert hashlib.sha256(data).hexdigest() == sha
    if size:
        assert len(data) == ref["bytes"]
    return json.loads(data)


start = decode(attrs(events["1"])["input"])[0]
admission = start["admission"]
plan = admission["plan"]
assert terminal["historySha256"] == "85c6ffa2aeabfa057b7bc90dc303f2d886819972f0c6bfed798a5f5d7a2f2e4c"
assert list(events) == list(map(str, range(1, 1545)))
original = artifact(plan, size=False)
for field in ("paths", "risks", "checks"):
    assert scenario[field] == original[field]
assert list(scenario["criteria"]) == [
    row["criterion"] for row in original["criterion_checks"] if row["stage"] == "acceptance"
]
executor = start["executor"]
assert hashlib.sha256((runtime / "runtime-bootstrap" / executor["path"]).read_bytes()).hexdigest() == executor["sha256"]
print("start", events["1"]["eventTime"], plan["sha256"], admission["planning"], executor["sha256"])
end = decode(attrs(events[terminal["terminalEvent"]])["result"])[0]
assert end["budget"] == terminal["budget"] and end["status"] == "cancelled"
stop_refs = iter(end["history"])
command_refs = iter(end["commands"])
groups = {str(g["event"]): list(g["requirements"]) for g in scenario["groups"]}
stops, limits, observed, materials, plans = [], [], [], [], []
causes = collections.Counter()
loaded = collections.Counter()
load_sets = collections.Counter()
role_plans = []
loads = []
for path in (runtime / "artifacts").iterdir():
    if not path.is_file():
        continue
    with path.open("rb") as stream:
        prefix = stream.read(128)
        if b'"kind":"reader-load"' in prefix or b'"kind":"reader-review-plan"' in prefix:
            ref = {"sha256": path.name, "bytes": path.stat().st_size}
            value = artifact(ref)
            if value["kind"] == "reader-load":
                loads.append((artifact(value["prepared"]["manifest"])["input"], ref))
            else:
                role_plans.append(value)


def count_load(ref):
    value = artifact(ref)
    files = tuple((r["path"], r["sha256"]) for r in value["refs"])
    loaded.update(files)
    load_sets[files] += 1
    print("load", ref["sha256"], len(files))


cause = None
review_input = None
for event_id, event in events.items():
    event_type = event["eventType"].removeprefix("EVENT_TYPE_")
    row = attrs(event)
    if event_type == "ACTIVITY_TASK_SCHEDULED":
        assert row["activityType"]["name"] != "writeLocalTask"
    if event_type == "ACTIVITY_TASK_COMPLETED":
        scheduled = attrs(events[row["scheduledEventId"]])
        activity = scheduled["activityType"]["name"]
        if activity == "captureTaskExecutionBudget":
            reading = decode(row["result"])[0]
            assert len(artifact(reading["manifest"])["credits"]) == reading["used"]
            if not limits or reading["limit"] != limits[-1]:
                limits.append(reading["limit"])
                print("limit", event_id, reading["limit"], reading["used"])
        if activity == "holdTaskExecution":
            ref = next(stop_refs)
            stop = artifact(ref)
            assert decode(row["result"])[0]["held"] == ref
            assert decode(scheduled["input"])[:4] == [
                stop["input"], stop["progress"], stop["stopped"], stop["reason"]
            ]
            assert stop["input"]["admission"] == admission
            assert stop["progress"]["planning"] == review_input
            assert cause is not None
            causes[cause] += 1
            stops.append(event_id)
            print("hold", len(stops), row["scheduledEventId"], event_id, event["eventTime"], cause)
            cause = review_input = None
    if event_type == "WORKFLOW_EXECUTION_UPDATE_COMPLETED":
        accepted = attrs(events[row["acceptedEventId"]])["acceptedRequest"]
        command = decode(accepted["input"]["args"])[0]
        ack = decode(row["outcome"]["success"])[0]
        assert command["action"] == "resume" and ack["authorization"] == next(command_refs)
        assert (ack["commandId"], ack["hash"]) == (command["commandId"], command["hash"])
        receipt = artifact(ack["authorization"])
        assert receipt["command"] == command
        admission = receipt["admission"]
        print("update", row["acceptedEventId"], event_id, command["action"])
    if event_type.startswith("CHILD_WORKFLOW_EXECUTION_") and event_type.endswith(("COMPLETED", "FAILED")):
        review_input = decode(attrs(events[row["initiatedEventId"]])["input"])[0]
        request = artifact(review_input["request"])
        plan = admission["plan"]
        artifact(plan, size=False)
        plans.append(plan["sha256"])
        # Ignore attempt, review ID and session. Include actual files and role scope.
        materials.append(json.dumps([plan["sha256"], request["expectedFiles"], request["roles"],
                                     request["evidence"]], sort_keys=True))
        print("review input", row["initiatedEventId"], event_id, plan["sha256"])
        [role_plan] = [p for p in role_plans if p["input"] == review_input]
        [decision] = role_plan["decisions"]
        matched = [ref for source, ref in loads if source == decision["input"]]
        for ref in matched:
            count_load(ref)
    if event_type == "CHILD_WORKFLOW_EXECUTION_COMPLETED":
        review = decode(row["result"])[0]
        assert not review["complete"] and artifact(review["manifest"])["input"] == review_input
        [answer] = review["answers"]
        assert answer["roleId"] == "architecture" and answer["source"] == "new"
        result = answer["result"]
        if result["status"] == "answered":
            response = artifact(result["answer"])
            report = response["report"]
            assert report["verdict"] == "FAIL" and all(f["blocking"] for f in report["findings"])
            assert ["ARCH-" + k for k in groups.pop(event_id)] == [f["id"] for f in report["findings"]]
            observed.append(response["observed"]["durationMs"])
            assert matched == [response["load"]]
            cause = "FAIL"
        else:
            assert result["status"] == "cancelled"
            stopped = artifact(result["stop"])
            assert stopped["confirmed"]
            sessions = {artifact(o)["raw"]["thread"]["id"] for o in stopped["observations"]}
            [session] = sessions
            assert all(artifact(ref)["session"] == session for ref in matched)
            cause = "cancelled"
    if event_type == "CHILD_WORKFLOW_EXECUTION_FAILED":
        cause = "child"
    if event_type in {"ACTIVITY_TASK_FAILED", "ACTIVITY_TASK_TIMED_OUT"}:
        activity = attrs(events[row["scheduledEventId"]])["activityType"]["name"]
        print("technical", event_id, event_type, activity)
        if activity != "captureTaskExecutionBudget":
            cause = activity

assert next(stop_refs, None) is None and next(command_refs, None) is None and not groups
assert limits == [21, 23, 25, 26, 28, 30, 32, 34, 36, 42]
assert len(stops) == 23 and stops[-1] == "1524" and len(end["commands"]) == 22
assert causes == {"FAIL": 14, "cancelled": 5, "child": 1,
                  "prepareTaskExecution": 1, "prepareSubstantialPlanning": 2}
assert end["budget"] == {k: reading[k] for k in ("limit", "used", "manifest")} and reading["used"] == 36
assert len(plans) == 20 and len(set(plans)) == 19 and len(set(materials)) == 20
assert sum(load_sets.values()) == len(load_sets) == 16
assert sum(len(set(files)) for files in load_sets) == sum(loaded.values()) == 999
assert len(loaded) == 199 and sum(observed) == 770887
def timestamp(event_id):
    return datetime.fromisoformat(events[event_id]["eventTime"].replace("Z", "+00:00"))


print("calendar to hold and terminal (microsecond precision)",
      timestamp(stops[-1]) - timestamp("1"), timestamp("1544") - timestamp("1"))
print("summary", causes, "answered ms", sum(observed))
print("reviews, unique plans, unique requests", len(plans), len(set(plans)), len(set(materials)))
print("loads, unique ordered lists, refs, unique path/hash", sum(load_sets.values()),
      len(load_sets), sum(loaded.values()), len(loaded))
print("terminal", terminal["cancelRequestEvent"], terminal["terminalEvent"],
      events[terminal["terminalEvent"]]["eventTime"], end["elapsedMs"])

runtime = runtime.parent / "templates-stage1"
done = json.loads((archive / "proofs/stage1/verified-done.json").read_bytes())
initial = artifact({"sha256": "6f7c1b942c327fc0805299db431865cb662719ac86a04be33b60eeac1dc46712"}, False)
final = artifact(done["budget"]["manifest"])
assert initial["binding"] == final["binding"] and initial["limit"] == 8
assert initial["credits"] == final["credits"][:len(initial["credits"])]
assert done["status"] == "done" and len(done["previousStops"]) == 5
assert done["attempt"] == 5 and len(initial["credits"]) == 2
assert final["limit"] == 25 and len(final["credits"]) == 21
first = artifact(done["previousStops"][0])
report = artifact(first["progress"]["records"][-1])["reports"][0]["report"]
assert report["findings"][0]["id"] == "REVIEW-ADR-CHECK"
print("stage 1", report["findings"][0]["id"], initial["limit"], len(final["credits"]), final["limit"])

path = archive.parent / "stage3-preview.kkk97wdq/confirmed-start-blocker.json"
data = path.read_bytes()
assert hashlib.sha256(data).hexdigest() == "805f6e395078591da013b44f4e2c9551c6e80d1f983dddeb3ea873bbe5f625ce"
blocked = json.loads(data)
confirmation = blocked["confirmation"]
assert confirmation["sessionWorkspace"] != confirmation["turnWorkspace"]
assert confirmation["mainBinding"] != confirmation["linkedBinding"]
assert not blocked["backend"]["startSent"] and not blocked["backend"]["newRunExists"]
print("stage 3", blocked["status"], blocked["worker"]["modelTurnsUsed"])
