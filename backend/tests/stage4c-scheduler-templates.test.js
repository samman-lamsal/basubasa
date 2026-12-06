"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const service = read("deploy/systemd/basubasa-moderation.service.in");
const timer = read("deploy/systemd/basubasa-moderation.timer.in");

test("4C: oneshot service is separate from the web API", () => {
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^WorkingDirectory=@APP_DIR@$/m);
  assert.match(service, /^User=@RUN_USER@$/m);
  assert.match(service, /^ExecStart=.*@NODE_BIN@ @APP_DIR@\/scripts\/mediaSafetyRunOnce\.js$/m);
  assert.doesNotMatch(service, /server\.js/);
});

test("4C: overlap guard, timeout and constrained execution", () => {
  assert.match(service, /ExecStart=\/usr\/bin\/flock -n /);
  assert.match(service, /\/usr\/bin\/timeout --signal=TERM --kill-after=10s 170s/);
  assert.match(service, /^TimeoutStartSec=185s$/m);
  assert.match(service, /^NoNewPrivileges=true$/m);
  assert.match(service, /^CPUQuota=80%$/m);
  assert.match(service, /^Nice=10$/m);
});

test("4C: timer starts after inactivity and targets one service", () => {
  assert.match(timer, /^Unit=basubasa-moderation\.service$/m);
  assert.match(timer, /^OnBootSec=5min$/m);
  assert.match(timer, /^OnUnitInactiveSec=10min$/m);
  assert.doesNotMatch(timer, /^OnCalendar=/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

test("4C: templates are unresolved and cannot be deployed unreviewed", () => {
  assert.match(service, /@APP_DIR@/);
  assert.match(service, /@RUN_USER@/);
  assert.match(service, /@NODE_BIN@/);
  assert.doesNotMatch(service, /^\[Install\]/m);
  assert.match(service, /TEMPLATE ONLY/);
  assert.match(timer, /TEMPLATE ONLY/);
});

test("4C: check-only probe contains no mutating commands", () => {
  const probe = read("scripts/stage4c-vps-scheduler-probe.sh");
  assert.match(probe, /systemctl list-timers/);
  assert.match(probe, /crontab -l/);
  assert.doesNotMatch(probe, /systemctl (?:start|enable|restart|stop|disable|daemon-reload)/);
  assert.doesNotMatch(probe, /crontab -[re]/);
});
