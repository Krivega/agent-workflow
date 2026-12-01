#!/bin/sh
# Run in a disposable Linux container with the built checkout mounted read-only at /repo.
set -eu
test -f /.dockerenv
work=/stand/workspace
mkdir -p "$work"
git init -q "$work"
git config --system --add safe.directory "$work"
home="$work/.git/agent-workflow"
install -d -m 3770 -g 2001 "$home"
install -d -m 0700 -o 1001 -g 2001 "$home/tasks"
install -d -m 0750 -g 2001 "$home/backend-assignments"
install -d -m 0700 "$home/dispatch"
install -d -m 0700 "$home/dispatch/lock"
printf '%s' '{"schemaVersion":1,"required":true}' > "$work/.git/agent-workflow-backend.json"
printf '%s' '{"schemaVersion":3,"newTasks":"blocked","bindings":[]}' > "$home/backend-policy.json"
printf '%s' retained > "$home/backend-assignments/anchor"
chgrp 2001 "$home/backend-policy.json" "$home/backend-assignments/anchor"
chmod 0640 "$home/backend-policy.json" "$home/backend-assignments/anchor"
python3 - <<'PY'
import os, struct
home="/stand/workspace/.git/agent-workflow"
for path, user, group, mask in [(home,5,7,7),(home+"/backend-policy.json",4,4,4),
                                  (home+"/backend-assignments",5,5,5),(home+"/backend-assignments/anchor",4,4,4)]:
    acl=[(1,7 if os.path.isdir(path) else 6,0xffffffff), (2,user,1002),
         (4,group,0xffffffff),(16,mask,0xffffffff),(32,0,0xffffffff)]
    os.setxattr(path,"system.posix_acl_access",struct.pack("<I",2)+b"".join(struct.pack("<HHI",*a) for a in acl))
PY
cat >/stand/check.mjs <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { publishFile } from '/repo/dist/adapters/artifacts/files.js';
import { taskBackendPolicy } from '/repo/dist/adapters/project/taskBackend.js';
const workspace = '/stand/workspace';
const h = taskBackendPolicy(workspace).home;
const worker = process.getuid() === 1001;
const deny = (effect) => assert.throws(effect, (reason) =>
  ['EACCES', 'EPERM', 'EEXIST', 'ENOTEMPTY'].includes(reason.code));
assert.equal(taskBackendPolicy(workspace).newTasks, 'blocked');
assert.equal(fs.readFileSync(h + '/backend-assignments/anchor','utf8'), 'retained');
for (const name of ['/backend-policy.json','/backend-assignments','/dispatch','/dispatch/lock']) {
  deny(() => fs.writeFileSync(h+name, 'forged', {flag:'wx'}));
  deny(() => fs.rmSync(h+name, {recursive:true}));
  deny(() => fs.renameSync(h+name, h+'/replacement'));
}
deny(() => fs.writeFileSync(h+'/backend-policy.json','forged'));
deny(() => fs.writeFileSync(h+'/backend-assignments/anchor','forged'));
deny(() => fs.renameSync(h,h+'.replaced'));
deny(() => fs.readdirSync(h+'/dispatch'));
const gate = h + '/tasks/activity';
const reservation = h + '/source-reservation';
if (worker) {
  publishFile(gate, Buffer.from('activity'));
  publishFile(reservation, Buffer.from('reservation'));
  assert.equal(fs.readFileSync(gate, 'utf8'), 'activity');
  assert.equal(fs.readFileSync(reservation, 'utf8'), 'reservation');
  assert(!fs.readdirSync(h).some((name) => name.startsWith('.pending-')));
} else {
  deny(() => fs.writeFileSync(gate, 'forged'));
  deny(() => fs.writeFileSync(reservation, 'forged'));
  deny(() => fs.unlinkSync(reservation));
  deny(() => publishFile(h+'/client-temp', Buffer.from('forged')));
}
console.log(JSON.stringify({ uid: process.getuid(), gid: process.getgid(), result: 'PASS' }));
JS
setpriv --reuid 1001 --regid 2001 --clear-groups node /stand/check.mjs
setpriv --reuid 1002 --regid 2002 --clear-groups node /stand/check.mjs
test "$(cat "$home/backend-assignments/anchor")" = retained
test "$(cat "$home/source-reservation")" = reservation
