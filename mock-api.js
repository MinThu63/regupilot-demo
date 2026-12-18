/*
 * ReguPilot demo: simulated backend.
 *
 * The dashboard (index.html + script.js + styles.css) is the real app's frontend, unchanged.
 * This file replaces the Node/MySQL/OpenAI backend: it intercepts every fetch('/api/...') call
 * and answers it from data/db.json (a snapshot of the real database), using the same queries
 * and rules as the server's routes/*.js. Changes a visitor makes are kept in their own browser
 * (localStorage) and never leave it. AI steps (impact assessment, gap analysis, PDF/URL
 * ingestion) are simulated with realistic, clearly demo-labelled results.
 */
(function () {
  'use strict';

  var realFetch = window.fetch.bind(window);
  var STORE_KEY = 'regupilot-demo-db';
  var DB = null;

  // ---------- state ----------
  var ready = realFetch('data/db.json', { cache: 'no-cache' })
    .then(function (r) { return r.json(); })
    .then(function (snapshot) {
      try {
        var saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
        if (saved && saved.exported_at === snapshot.exported_at) { DB = saved; return; }
      } catch (e) { /* storage unavailable or corrupt: start fresh */ }
      DB = snapshot;
      shiftToToday(DB);
    });

  // Move the sample activity forward by whole days so the newest item is from today,
  // keeping "2d ago", deadlines and charts looking current whenever the demo is opened.
  // (Official publication dates are left as they are.)
  var DATE_FIELDS = ['created_at', 'detected_at', 'identified_at', 'ingested_at', 'timestamp', 'deadline', 'last_updated', 'reviewed_at'];
  function shiftToToday(db) {
    var latest = 0;
    db.audit_logs.concat(db.alerts).forEach(function (r) {
      var t = Date.parse(r.timestamp || r.created_at);
      if (t > latest) latest = t;
    });
    var days = Math.floor((Date.now() - latest) / 86400000);
    if (!(days > 0)) return;
    var ms = days * 86400000;
    Object.keys(db).forEach(function (table) {
      if (!Array.isArray(db[table])) return;
      db[table].forEach(function (row) {
        DATE_FIELDS.forEach(function (f) {
          if (row[f]) row[f] = new Date(Date.parse(row[f]) + ms).toISOString();
        });
      });
    });
  }

  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(DB)); } catch (e) { /* demo still works in memory */ }
  }

  window.resetReguPilotDemo = function () {
    try { localStorage.removeItem(STORE_KEY); } catch (e) {}
    location.reload();
  };

  // ---------- helpers ----------
  function nowIso() { return new Date().toISOString(); }
  function nextId(table, key) {
    return DB[table].reduce(function (m, r) { return Math.max(m, r[key] || 0); }, 0) + 1;
  }
  function find(table, key, id) {
    id = Number(id);
    for (var i = 0; i < DB[table].length; i++) if (DB[table][i][key] === id) return DB[table][i];
    return null;
  }
  function byTimeDesc(field) { return function (a, b) { return String(b[field]).localeCompare(String(a[field])); }; }
  function byTimeAsc(field) { return function (a, b) { return String(a[field]).localeCompare(String(b[field])); }; }
  function copy(o) { return Object.assign({}, o); }

  // MySQL DATE() as the server computes it (Singapore time), serialised like mysql2 does.
  function sgDate(iso) {
    var d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  }
  function sgMidnightIso(day) { return new Date(day + 'T00:00:00+08:00').toISOString(); }
  function addDaysIso(days) {
    var day = sgDate(new Date(Date.now() + days * 86400000).toISOString());
    return sgMidnightIso(day);
  }

  function audit(userId, action, table, id, desc) {
    DB.audit_logs.push({
      log_id: nextId('audit_logs', 'log_id'), user_id: userId || 1, action_type: action,
      target_table: table, target_id: Number(id) || 0, description: desc, timestamp: nowIso()
    });
  }

  function regSourceUrl(reg) {
    var src = find('regulatory_sources', 'source_id', reg.source_id);
    return reg.source_url || (src ? src.base_url : null);
  }
  function latestChange(regId) {
    return DB.regulation_changes.filter(function (c) { return c.reg_id === regId; })
      .sort(byTimeDesc('detected_at'))[0] || null;
  }
  function taskOfAlert(alertId) {
    var link = DB.task_alerts.find(function (l) { return l.alert_id === alertId; });
    return link ? find('tasks', 'task_id', link.task_id) : null;
  }
  function taskOfGap(gapId) {
    var link = DB.task_gaps.find(function (l) { return l.gap_id === gapId; });
    return link ? find('tasks', 'task_id', link.task_id) : null;
  }
  function departmentFor(category) {
    var cat = String(category || '').toLowerCase();
    var d = DB.departments.find(function (dep) {
      return String(dep.responsible_categories || '').toLowerCase().split(',').some(function (c) { return c && cat.indexOf(c.trim()) !== -1; });
    });
    return d ? d.dept_name : 'Compliance Operations';
  }

  function json(status, body) {
    return new Response(JSON.stringify(body), { status: status, headers: { 'Content-Type': 'application/json' } });
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---------- simulated AI pipeline (what the 7 agents do after ingestion) ----------
  var IMPACTS = [
    { score: 'High', severity: 'Immediate Action Required', days: 7 },
    { score: 'Medium', severity: 'Review Recommended', days: 14 }
  ];

  function pickPolicy(reg) {
    var words = (reg.title + ' ' + reg.category).toLowerCase().split(/[^a-z]+/).filter(function (w) { return w.length > 3; });
    var best = null, bestScore = -1;
    DB.internal_policies.forEach(function (p) {
      var name = (p.policy_name + ' ' + p.description).toLowerCase();
      var s = words.reduce(function (n, w) { return n + (name.indexOf(w) !== -1 ? 1 : 0); }, 0);
      if (s > bestScore) { best = p; bestScore = s; }
    });
    return best;
  }

  function runPipeline(reg, isUpdate, userId) {
    var impact = IMPACTS[reg.reg_id % IMPACTS.length];
    var dept = departmentFor(reg.category);
    var policy = pickPolicy(reg);

    // 1. Impact Assessment Agent
    setTimeout(function () {
      var prev = latestChange(reg.reg_id);
      var change = {
        change_id: nextId('regulation_changes', 'change_id'), reg_id: reg.reg_id,
        previous_version: prev ? prev.new_version : (isUpdate ? '1.00' : '0.00'),
        new_version: prev ? (Number(prev.new_version) + 1).toFixed(2) : (isUpdate ? '2.00' : '1.00'),
        semantic_differences: '[Demo simulation] ' + (isUpdate ? 'Updated' : 'New') + ' requirements detected in "' + reg.title +
          '". In the live system GPT-4o-mini compares old vs new text and lists what was added, removed and modified.',
        impact_score: impact.score, explicit_deadline: null, affected_areas: 'Compliance Monitoring, Policy Management',
        change_diff: JSON.stringify({ added: ['New reporting requirement (simulated)'], removed: [], modified: ['Updated control expectations (simulated)'] }),
        old_content: isUpdate ? '(previous version text)' : null, new_content: reg.content, detected_at: nowIso()
      };
      DB.regulation_changes.push(change);
      var alert = {
        alert_id: nextId('alerts', 'alert_id'), reg_id: reg.reg_id, change_id: change.change_id,
        severity_level: impact.severity, department: dept, status: 'Unread', created_at: nowIso()
      };
      DB.alerts.push(alert);
      audit(1, 'IMPACT_ASSESSED', 'regulation_changes', change.change_id,
        'Impact assessed for ' + reg.title + ': ' + impact.score + ' (demo simulation)');
      save();

      // 2. Gap Analysis Agent
      setTimeout(function () {
        var gap = null;
        if (policy) {
          gap = {
            gap_id: nextId('compliance_gaps', 'gap_id'), reg_id: reg.reg_id, policy_id: policy.policy_id,
            gap_description: '[Missing Procedure] ' + policy.policy_name + ' does not yet cover the requirements introduced by "' +
              reg.title + '" (demo simulation).',
            status: 'Open', identified_at: nowIso()
          };
          DB.compliance_gaps.push(gap);
          audit(1, 'LLM_CLUSTER_GAP_ANALYSIS', 'compliance_gaps', gap.gap_id,
            'Gap found between ' + reg.title + ' and ' + policy.policy_name + ' (demo simulation)');
        }

        // 3. Task Orchestration Agent
        var task = {
          task_id: nextId('tasks', 'task_id'), alert_id: alert.alert_id, gap_id: null, assigned_to: null, department: dept,
          title: 'Review and update procedures for ' + reg.title,
          description: '[Auto-generated | Category: ' + reg.category + ' | Severity: ' + impact.score + ']\n\n' +
            'Demo simulation: assess the new requirements, update the affected policy and confirm controls are in place.',
          deadline: addDaysIso(impact.days), status: 'Pending', created_at: nowIso()
        };
        DB.tasks.push(task);
        DB.task_alerts.push({ task_id: task.task_id, alert_id: alert.alert_id });
        if (gap) DB.task_gaps.push({ task_id: task.task_id, gap_id: gap.gap_id });
        audit(1, 'TASK_AUTO_CREATED', 'tasks', task.task_id, 'Task auto-created for ' + dept + ': ' + task.title);
        audit(1, 'NOTIFICATION_SENT', 'alerts', alert.alert_id, 'Digest email queued for ' + impact.severity + ' alert (demo: no email sent)');
        save();
      }, 2500);
    }, 2500);
  }

  function ingest(fields, userId, origin) {
    var sourceId = Number(fields.source_id) || DB.regulatory_sources[0].source_id;
    var title = (fields.title || '').trim() || origin.fallbackTitle;
    var matched = DB.regulations.find(function (r) { return r.title.toLowerCase() === title.toLowerCase(); }) || null;
    var content = '[Demo simulation] ' + origin.what + '. In the live system the full text is extracted' +
      (origin.kind === 'pdf' ? ' from the PDF' : ' with a headless browser') + ' and passed through the 7-agent AI pipeline.';
    var reg;
    if (matched) {
      reg = matched;
      reg.content = content;
      reg.version = (Number(reg.version || 1) + 1).toFixed(2);
    } else {
      reg = {
        reg_id: nextId('regulations', 'reg_id'), source_id: sourceId, title: title, category: fields.category || 'AML',
        content: content, version: '1.00', published_date: null, source_url: origin.url || null, ingested_at: nowIso()
      };
      DB.regulations.push(reg);
    }
    audit(userId, origin.kind === 'pdf' ? 'PDF_UPLOADED' : 'URL_SCRAPED', 'regulations', reg.reg_id,
      (origin.kind === 'pdf' ? 'PDF uploaded: ' : 'Scraped URL: ') + title + ' (demo simulation)');
    save();
    runPipeline(reg, !!matched, userId);
    return { reg: reg, isUpdate: !!matched, matched: matched, chars: content.length };
  }

  // ---------- routes (ported from routes/*.js) ----------
  var routes = [];
  function on(method, pattern, handler) {
    var keys = [];
    var rx = new RegExp('^' + pattern.replace(/:(\w+)/g, function (_, k) { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method: method, rx: rx, keys: keys, handler: handler });
  }

  // auth.js
  on('POST', '/api/login', function (req) {
    var b = req.body || {};
    if (!b.email || !b.password) return json(400, { error: 'Email and password are required' });
    var u = DB.users.find(function (x) { return x.email === b.email; });
    if (!u || b.password !== '123456') return json(401, { error: 'Invalid email or password' });
    audit(u.user_id, 'LOGIN', 'users', u.user_id, u.username + ' logged in');
    save();
    return json(200, { message: 'Login successful', user: { user_id: u.user_id, username: u.username, email: u.email, role: u.role } });
  });
  on('GET', '/api/users', function () {
    return json(200, DB.users.map(function (u) { return { user_id: u.user_id, username: u.username, email: u.email, role: u.role }; }));
  });

  // alerts.js
  on('GET', '/api/alerts', function () {
    var rows = DB.alerts.map(function (a) {
      var r = find('regulations', 'reg_id', a.reg_id);
      if (!r) return null;
      var rc = a.change_id ? find('regulation_changes', 'change_id', a.change_id) : null;
      var t = taskOfAlert(a.alert_id);
      return {
        alert_id: a.alert_id, reg_id: a.reg_id, change_id: a.change_id, department: a.department, title: r.title,
        category: r.category, severity_level: a.severity_level, status: a.status, created_at: a.created_at,
        source_url: regSourceUrl(r), impact_score: rc ? rc.impact_score : null,
        semantic_differences: rc ? rc.semantic_differences : null,
        auto_task: t ? { task_id: t.task_id, task_title: t.title, task_status: t.status } : null
      };
    }).filter(Boolean).sort(byTimeDesc('created_at'));
    return json(200, rows);
  });
  on('PATCH', '/api/alerts/bulk', function (req) {
    var b = req.body || {};
    if (['Unread', 'Read', 'Dismissed'].indexOf(b.status) === -1) return json(400, { error: 'Invalid status' });
    var n = 0;
    DB.alerts.forEach(function (a) { if (!b.severity_filter || a.severity_level === b.severity_filter) { a.status = b.status; n++; } });
    audit(b.user_id, 'BULK_STATUS_UPDATE', 'alerts', 0, 'Bulk updated ' + n + ' alerts to ' + b.status);
    save();
    return json(200, { message: 'Updated ' + n + ' alerts', affected: n });
  });
  on('PATCH', '/api/alerts/:id', function (req, p) {
    var b = req.body || {};
    if (['Unread', 'Read', 'Dismissed'].indexOf(b.status) === -1) return json(400, { error: 'Invalid status. Allowed values: Unread, Read, Dismissed' });
    var a = find('alerts', 'alert_id', p.id);
    if (!a) return json(404, { error: 'Alert not found' });
    a.status = b.status;
    audit(b.user_id, 'STATUS_UPDATE', 'alerts', p.id, 'Alert ' + p.id + ' status changed to ' + b.status);
    save();
    return json(200, { message: 'Alert status updated successfully', alert_id: p.id });
  });

  // dashboard.js
  on('GET', '/api/dashboard/summary', function () {
    var s = { total: 0, unread: 0, readCount: 0, dismissed: 0, immediate: 0, review: 0, informational: 0 };
    DB.alerts.forEach(function (a) {
      s.total++;
      if (a.status === 'Unread') s.unread++;
      if (a.status === 'Read') s.readCount++;
      if (a.status === 'Dismissed') s.dismissed++;
      if (a.severity_level === 'Immediate Action Required') s.immediate++;
      if (a.severity_level === 'Review Recommended') s.review++;
      if (a.severity_level === 'Informational') s.informational++;
    });
    // mysql2 returns SUM() as a string
    ['unread', 'readCount', 'dismissed', 'immediate', 'review', 'informational'].forEach(function (k) { s[k] = String(s[k]); });
    return json(200, s);
  });
  on('GET', '/api/dashboard/categories', function () {
    var counts = {};
    DB.regulation_changes.forEach(function (c) {
      var r = find('regulations', 'reg_id', c.reg_id);
      if (r) counts[r.category] = (counts[r.category] || 0) + 1;
    });
    return json(200, Object.keys(counts).map(function (k) { return { category: k, change_count: counts[k] }; }));
  });
  function groupByDay(rows, field, extra) {
    var days = {};
    rows.forEach(function (r) { var d = sgDate(r[field]); (days[d] = days[d] || []).push(r); });
    return Object.keys(days).sort().map(function (d) { return extra(sgMidnightIso(d), days[d]); });
  }
  on('GET', '/api/dashboard/trends', function () {
    return json(200, groupByDay(DB.alerts, 'created_at', function (date, rs) { return { date: date, count: rs.length }; }));
  });
  on('GET', '/api/dashboard/gap-resolution', function () {
    var f = function (date, rs) { return { date: date, count: rs.length }; };
    return json(200, {
      opened: groupByDay(DB.compliance_gaps, 'identified_at', f),
      resolved: groupByDay(DB.compliance_gaps.filter(function (g) { return g.status === 'Remediated'; }), 'identified_at', f)
    });
  });
  on('GET', '/api/dashboard/response-time', function () {
    return json(200, groupByDay(DB.alerts, 'created_at', function (date, rs) {
      return {
        date: date, total: rs.length,
        reviewed: rs.filter(function (a) { return a.status === 'Read' || a.status === 'Dismissed'; }).length,
        pending: rs.filter(function (a) { return a.status === 'Unread'; }).length
      };
    }));
  });
  on('GET', '/api/dashboard/source-activity', function () {
    return json(200, DB.regulatory_sources.map(function (s) {
      var regs = DB.regulations.filter(function (r) { return r.source_id === s.source_id; });
      var rowCount = 0, changeCount = 0;
      regs.forEach(function (r) {
        var ch = DB.regulation_changes.filter(function (c) { return c.reg_id === r.reg_id; }).length;
        rowCount += Math.max(ch, 1); changeCount += ch; // LEFT JOIN row multiplication, as in SQL
      });
      return { source_name: s.source_name, regulation_count: rowCount, change_count: changeCount };
    }).sort(function (a, b) { return b.change_count - a.change_count; }));
  });
  on('GET', '/api/dashboard/task-deadlines', function () {
    var rows = DB.tasks.filter(function (t) { return t.status !== 'Completed' && t.assigned_to; })
      .map(function (t) {
        var u = find('users', 'user_id', t.assigned_to);
        return u ? { title: t.title, deadline: t.deadline, status: t.status, assignee: u.username } : null;
      }).filter(Boolean).sort(byTimeAsc('deadline')).slice(0, 15);
    return json(200, rows);
  });

  // regulations.js
  on('GET', '/api/regulations', function (req) {
    var q = req.query;
    var page = parseInt(q.get('page')) || 1, limit = parseInt(q.get('limit')) || 20;
    var search = (q.get('search') || '').toLowerCase(), source = q.get('source') || '', category = (q.get('category') || '').toLowerCase();
    var rows = DB.regulations.map(function (r) {
      var s = find('regulatory_sources', 'source_id', r.source_id);
      if (!s) return null;
      return {
        reg_id: r.reg_id, source_name: s.source_name, title: r.title, category: r.category, content: r.content,
        version: r.version, published_date: r.published_date, ingested_at: r.ingested_at, source_url: r.source_url || s.base_url
      };
    }).filter(Boolean).filter(function (r) {
      if (search && r.title.toLowerCase().indexOf(search) === -1 && String(r.category).toLowerCase().indexOf(search) === -1) return false;
      if (source && r.source_name !== source) return false;
      if (category && String(r.category).toLowerCase().indexOf(category) === -1) return false;
      return true;
    }).sort(byTimeDesc('ingested_at'));
    var total = rows.length;
    return json(200, { data: rows.slice((page - 1) * limit, page * limit), total: total, page: page, limit: limit, totalPages: Math.ceil(total / limit) });
  });
  on('POST', '/api/regulations', function (req) {
    var b = req.body || {};
    if (!b.source_id || !b.title || !b.category || !b.content) return json(400, { error: 'source_id, title, category, and content are required' });
    if (!find('regulatory_sources', 'source_id', b.source_id)) return json(400, { error: 'Source not found' });
    var id = nextId('regulations', 'reg_id');
    DB.regulations.push({ reg_id: id, source_id: Number(b.source_id), title: b.title, category: b.category, content: b.content,
      version: b.version || '1.00', published_date: b.published_date || null, source_url: null, ingested_at: nowIso() });
    save();
    return json(201, { message: 'Regulation created', reg_id: id });
  });
  on('PUT', '/api/regulations/:id', function (req, p) {
    var r = find('regulations', 'reg_id', p.id);
    if (!r) return json(404, { error: 'Regulation not found' });
    ['title', 'category', 'content', 'version', 'published_date'].forEach(function (k) { if (req.body[k] !== undefined) r[k] = req.body[k]; });
    save();
    return json(200, { message: 'Regulation updated', reg_id: p.id });
  });
  on('POST', '/api/regulations/upload-pdf', async function (req) {
    var f = req.form;
    var file = f && f.get('pdf');
    if (!file) return json(400, { error: 'No PDF file uploaded' });
    await wait(1800);
    var r = ingest({ title: f.get('title'), category: f.get('category'), source_id: f.get('source_id') }, 1,
      { kind: 'pdf', what: 'Uploaded file "' + file.name + '"', fallbackTitle: file.name.replace(/\.pdf$/i, '') });
    return json(201, {
      message: r.isUpdate ? 'PDF uploaded as UPDATE to existing regulation. Old vs New comparison available in Changes & Impact.'
        : 'PDF uploaded as new regulation. AI pipeline triggered.',
      reg_id: r.reg.reg_id, is_update: r.isUpdate, matched_regulation: r.matched ? r.matched.title : null,
      chars_extracted: r.chars, pages: 1
    });
  });
  on('POST', '/api/regulations/scrape-url', async function (req) {
    var b = req.body || {};
    if (!b.url) return json(400, { error: 'URL is required' });
    await wait(2200);
    var slug = '';
    try { slug = decodeURIComponent(new URL(b.url).pathname.split('/').filter(Boolean).pop() || ''); } catch (e) {}
    var fallback = slug ? slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); }) : 'Scraped Regulation';
    var r = ingest(b, 1, { kind: 'url', what: 'Scraped page ' + b.url, fallbackTitle: fallback, url: b.url });
    return json(201, {
      message: r.isUpdate ? 'URL scraped as UPDATE. Old vs New comparison available.' : 'URL scraped as new regulation. AI pipeline triggered.',
      reg_id: r.reg.reg_id, is_update: r.isUpdate, matched_regulation: r.matched ? r.matched.title : null,
      title: r.reg.title, chars_extracted: r.chars
    });
  });

  // changes.js
  function changeRow(c, extra) {
    var r = find('regulations', 'reg_id', c.reg_id);
    if (!r) return null;
    var row = {
      change_id: c.change_id, reg_id: c.reg_id, regulation_title: r.title, previous_version: c.previous_version,
      new_version: c.new_version, semantic_differences: c.semantic_differences, impact_score: c.impact_score,
      affected_areas: c.affected_areas, explicit_deadline: c.explicit_deadline, detected_at: c.detected_at, source_url: regSourceUrl(r)
    };
    return extra ? extra(row, c, r) : row;
  }
  on('GET', '/api/regulation-changes', function () {
    return json(200, DB.regulation_changes.map(function (c) { return changeRow(c); }).filter(Boolean).sort(byTimeDesc('detected_at')));
  });
  on('GET', '/api/regulation-changes/impact', function () {
    var order = { Critical: 1, High: 2, Medium: 3, Low: 4 };
    var rows = [];
    DB.regulation_changes.forEach(function (c) {
      var alerts = DB.alerts.filter(function (a) { return a.change_id === c.change_id; });
      (alerts.length ? alerts : [null]).forEach(function (a) {
        var row = changeRow(c, function (row, c, r) {
          row.category = r.category;
          row.has_diff = c.old_content ? 1 : 0;
          row.alert_id = a ? a.alert_id : null;
          row.severity_level = a ? a.severity_level : null;
          row.department = a ? a.department : null;
          var t = a ? taskOfAlert(a.alert_id) : null;
          row.auto_task_id = t ? t.task_id : null;
          row.auto_task_title = t ? t.title : null;
          row.auto_task_status = t ? t.status : null;
          row.auto_task_deadline = t ? t.deadline : null;
          row.auto_task_dept = t ? t.department : null;
          return row;
        });
        if (row) rows.push(row);
      });
    });
    rows.sort(function (a, b) {
      var d = (order[a.impact_score] || 0) - (order[b.impact_score] || 0);
      return d || String(b.detected_at).localeCompare(String(a.detected_at));
    });
    return json(200, rows);
  });
  on('GET', '/api/regulation-changes/detail/:changeId', function (req, p) {
    var c = find('regulation_changes', 'change_id', p.changeId);
    var row = c && changeRow(c, function (row, c, r) {
      row.category = r.category;
      row.old_content = c.old_content;
      row.new_content = c.new_content;
      row.change_diff = c.change_diff;
      try { if (c.change_diff) row.change_diff = JSON.parse(c.change_diff); } catch (e) {}
      return row;
    });
    if (!row) return json(404, { error: 'Change not found' });
    return json(200, row);
  });
  on('GET', '/api/regulation-changes/:regId', function (req, p) {
    return json(200, DB.regulation_changes.filter(function (c) { return c.reg_id === Number(p.regId); }).map(function (c) {
      var r = find('regulations', 'reg_id', c.reg_id);
      return { change_id: c.change_id, regulation_title: r ? r.title : null, previous_version: c.previous_version,
        new_version: c.new_version, semantic_differences: c.semantic_differences, impact_score: c.impact_score, detected_at: c.detected_at };
    }));
  });

  // tasks.js
  on('GET', '/api/tasks', function () {
    return json(200, DB.tasks.slice().sort(byTimeDesc('created_at')).map(function (t) {
      return {
        task_id: t.task_id, title: t.title, description: t.description, department: t.department, deadline: t.deadline,
        status: t.status, created_at: t.created_at,
        gap_ids: DB.task_gaps.filter(function (l) { return l.task_id === t.task_id; }).map(function (l) { return l.gap_id; }),
        alert_ids: DB.task_alerts.filter(function (l) { return l.task_id === t.task_id; }).map(function (l) { return l.alert_id; })
      };
    }));
  });
  on('POST', '/api/tasks', function (req) {
    var b = req.body || {};
    if (!b.department || !b.title || !b.deadline) return json(400, { error: 'department, title, and deadline are required' });
    var id = nextId('tasks', 'task_id');
    DB.tasks.push({ task_id: id, alert_id: b.alert_id || null, gap_id: null, assigned_to: null, department: b.department, title: b.title,
      description: b.description || null, deadline: new Date(b.deadline + 'T00:00:00+08:00').toISOString(), status: 'Pending', created_at: nowIso() });
    if (b.alert_id) DB.task_alerts.push({ task_id: id, alert_id: Number(b.alert_id) });
    audit(1, 'TASK_CREATED', 'tasks', id, 'Task created: ' + b.title + ' (Department: ' + b.department + ')');
    save();
    return json(201, { message: 'Task created', task_id: id });
  });
  on('PATCH', '/api/tasks/:id', function (req, p) {
    var b = req.body || {};
    if (['Pending', 'In Progress', 'Completed'].indexOf(b.status) === -1) return json(400, { error: 'Invalid status. Allowed values: Pending, In Progress, Completed' });
    var t = find('tasks', 'task_id', p.id);
    if (!t) return json(404, { error: 'Task not found' });
    t.status = b.status;
    var links = DB.task_gaps.filter(function (l) { return l.task_id === t.task_id; });
    if (links.length) {
      var gapStatus = b.status === 'Completed' ? 'Remediated' : 'In Review';
      links.forEach(function (l) { var g = find('compliance_gaps', 'gap_id', l.gap_id); if (g) g.status = gapStatus; });
      audit(b.user_id, 'GAP_AUTO_STATUS', 'compliance_gaps', 0, 'Task ' + p.id + ' → ' + b.status + ': Updated ' + links.length + ' linked gaps to ' + gapStatus);
    }
    audit(b.user_id, 'STATUS_UPDATE', 'tasks', p.id, 'Task ' + p.id + ' status changed to ' + b.status);
    save();
    return json(200, { message: 'Task status updated', task_id: p.id });
  });
  on('DELETE', '/api/tasks/:id', function (req, p) {
    var t = find('tasks', 'task_id', p.id);
    if (!t) return json(404, { error: 'Task not found' });
    DB.tasks = DB.tasks.filter(function (x) { return x !== t; });
    DB.task_gaps = DB.task_gaps.filter(function (l) { return l.task_id !== t.task_id; });
    DB.task_alerts = DB.task_alerts.filter(function (l) { return l.task_id !== t.task_id; });
    audit(1, 'TASK_DELETED', 'tasks', p.id, 'Task ' + p.id + ' deleted');
    save();
    return json(200, { message: 'Task deleted' });
  });

  // gaps.js
  on('GET', '/api/compliance-gaps', function () {
    return json(200, DB.compliance_gaps.map(function (g) {
      var r = find('regulations', 'reg_id', g.reg_id), ip = find('internal_policies', 'policy_id', g.policy_id);
      if (!r || !ip) return null;
      var rc = latestChange(g.reg_id), t = taskOfGap(g.gap_id);
      return {
        gap_id: g.gap_id, reg_id: g.reg_id, policy_id: g.policy_id, gap_description: g.gap_description, status: g.status,
        regulation_title: r.title, regulation_content: r.content, policy_name: ip.policy_name, policy_description: ip.description,
        identified_at: g.identified_at, source_url: regSourceUrl(r),
        semantic_differences: rc ? rc.semantic_differences : null, impact_score: rc ? rc.impact_score : null,
        linked_task_id: t ? t.task_id : null, linked_task_title: t ? t.title : null, linked_task_status: t ? t.status : null
      };
    }).filter(Boolean).sort(byTimeDesc('identified_at')));
  });
  on('POST', '/api/compliance-gaps/analyze', async function (req) {
    var b = req.body || {};
    if (!b.reg_id || !b.policy_id) return json(400, { error: 'reg_id and policy_id are required' });
    var r = find('regulations', 'reg_id', b.reg_id);
    if (!r) return json(404, { error: 'Regulation not found' });
    var ip = find('internal_policies', 'policy_id', b.policy_id);
    if (!ip) return json(404, { error: 'Policy not found' });
    await wait(2600);
    var known = DB.compliance_gaps.filter(function (g) { return g.reg_id === r.reg_id && g.policy_id === ip.policy_id; });
    var gaps = known.slice(0, 3).map(function (g, i) {
      return { description: g.gap_description, severity: i === 0 ? 'High' : 'Medium',
        recommendation: 'Update ' + ip.policy_name + ' with a documented procedure that addresses this requirement.' };
    });
    if (!gaps.length) {
      gaps = [
        { description: '[Insufficient Detail] ' + ip.policy_name + ' does not specify how requirements in "' + r.title + '" are monitored on an ongoing basis.',
          severity: 'Medium', recommendation: 'Add a monitoring step with an owner and review frequency.' },
        { description: '[Missing Control] No documented escalation path when a breach of "' + r.title + '" is detected.',
          severity: 'High', recommendation: 'Define escalation to the Compliance Officer within a set timeframe.' }
      ];
    }
    ip.description += '\n\n[⚠️ REVIEW NEEDED - ' + sgDate(nowIso()) + '] AI gap analysis identified compliance gaps against ' + r.title + '. Please review and update this policy.';
    audit(b.user_id, 'POLICY_FLAGGED', 'internal_policies', ip.policy_id, 'Policy auto-flagged for review after gap analysis against ' + r.title);
    save();
    return json(200, {
      regulation: r.title, policy: ip.policy_name, reg_id: b.reg_id, policy_id: b.policy_id,
      analysis: { has_gaps: true, gaps: gaps, compliance_score: 100 - gaps.length * 15,
        recommendations: ['Demo simulation: in the live system these findings come from GPT-4o-mini with RAG over your policies.'] }
    });
  });
  on('POST', '/api/compliance-gaps', function (req) {
    var b = req.body || {};
    if (!b.reg_id || !b.policy_id || !b.gap_description) return json(400, { error: 'reg_id, policy_id, and gap_description are required' });
    var id = nextId('compliance_gaps', 'gap_id');
    DB.compliance_gaps.push({ gap_id: id, reg_id: Number(b.reg_id), policy_id: Number(b.policy_id), gap_description: b.gap_description, status: 'Open', identified_at: nowIso() });
    audit(b.user_id, 'GAP_CREATED', 'compliance_gaps', id, 'Gap created: ' + b.gap_description.substring(0, 100));
    save();
    return json(201, { message: 'Gap created', gap_id: id });
  });
  on('POST', '/api/compliance-gaps/analyze-all', async function (req) {
    await wait(3000);
    var clusters = {};
    DB.regulations.forEach(function (r) { clusters[r.category] = 1; });
    var n = Object.keys(clusters).length;
    audit((req.body || {}).user_id, 'BULK_CLUSTER_ANALYSIS', 'compliance_gaps', 0, 'Cluster analysis complete: 0 gaps across ' + n + ' clusters');
    save();
    return json(200, { message: 'Cluster analysis complete', total_gaps_found: 0, clusters_analyzed: n, details: [] });
  });
  on('POST', '/api/compliance-gaps/:id/link-task', function (req, p) {
    var b = req.body || {};
    if (!b.title || !b.deadline || !b.department) return json(400, { error: 'title, deadline, and department are required' });
    var g = find('compliance_gaps', 'gap_id', p.id);
    if (!g) return json(404, { error: 'Gap not found' });
    var id = nextId('tasks', 'task_id');
    DB.tasks.push({ task_id: id, alert_id: null, gap_id: null, assigned_to: null, department: b.department, title: b.title,
      description: b.description || null, deadline: new Date(b.deadline + 'T00:00:00+08:00').toISOString(), status: 'Pending', created_at: nowIso() });
    DB.task_gaps.push({ task_id: id, gap_id: g.gap_id });
    if (g.status === 'Open') g.status = 'In Review';
    audit(1, 'TASK_CREATED', 'tasks', id, 'Manual task linked to gap #' + p.id + ': ' + b.title + ' (Department: ' + b.department + ')');
    save();
    return json(201, { message: 'Task created and linked to gap', task_id: id, gap_id: parseInt(p.id) });
  });
  on('PATCH', '/api/compliance-gaps/:id', function (req, p) {
    var b = req.body || {};
    if (['Open', 'In Review', 'Remediated'].indexOf(b.status) === -1) return json(400, { error: 'Invalid status. Allowed values: Open, In Review, Remediated' });
    var g = find('compliance_gaps', 'gap_id', p.id);
    if (!g) return json(404, { error: 'Gap not found' });
    g.status = b.status;
    audit(b.user_id, 'STATUS_UPDATE', 'compliance_gaps', p.id, 'Gap ' + p.id + ' status changed to ' + b.status);
    save();
    return json(200, { message: 'Gap status updated', gap_id: p.id });
  });

  // sources.js
  on('GET', '/api/regulatory-sources', function () {
    return json(200, DB.regulatory_sources.slice().sort(function (a, b) { return a.source_id - b.source_id; }));
  });
  on('POST', '/api/regulatory-sources', function (req) {
    var b = req.body || {};
    if (!b.source_name || !b.scrape_url || !b.link_selector) return json(400, { error: 'source_name, scrape_url, and link_selector are required' });
    var origin = b.base_domain;
    if (!origin) { try { origin = new URL(b.scrape_url).origin; } catch (e) { origin = b.scrape_url; } }
    var id = nextId('regulatory_sources', 'source_id');
    DB.regulatory_sources.push({ source_id: id, source_name: b.source_name, base_url: b.base_url || b.base_domain || b.scrape_url,
      scrape_url: b.scrape_url, link_selector: b.link_selector, base_domain: origin, category: b.category || 'AML', is_active: 1, created_at: nowIso() });
    save();
    return json(201, { message: 'Source created', source_id: id });
  });
  on('PUT', '/api/regulatory-sources/:id', function (req, p) {
    var s = find('regulatory_sources', 'source_id', p.id);
    var keys = ['source_name', 'base_url', 'scrape_url', 'link_selector', 'base_domain', 'category', 'is_active'];
    if (!keys.some(function (k) { return req.body[k] !== undefined; })) return json(400, { error: 'No fields to update' });
    if (!s) return json(404, { error: 'Source not found' });
    keys.forEach(function (k) { if (req.body[k] !== undefined) s[k] = req.body[k]; });
    save();
    return json(200, { message: 'Source updated', source_id: p.id });
  });
  on('DELETE', '/api/regulatory-sources/:id', function (req, p) {
    var s = find('regulatory_sources', 'source_id', p.id);
    if (!s) return json(404, { error: 'Source not found' });
    DB.regulatory_sources = DB.regulatory_sources.filter(function (x) { return x !== s; });
    save();
    return json(200, { message: 'Source deleted' });
  });

  // policies.js
  on('GET', '/api/internal-policies', function () {
    return json(200, DB.internal_policies.map(function (ip) {
      return {
        policy_id: ip.policy_id, policy_name: ip.policy_name, description: ip.description, is_simulated: ip.is_simulated,
        last_updated: ip.last_updated,
        version_count: DB.policy_versions.filter(function (v) { return v.policy_id === ip.policy_id; }).length,
        ai_generated: DB.audit_logs.filter(function (l) {
          return l.target_table === 'internal_policies' && l.target_id === ip.policy_id && (l.action_type === 'AI_POLICY_CREATED' || l.action_type === 'AI_POLICY_UPDATED');
        }).length
      };
    }).sort(function (a, b) { return (a.is_simulated - b.is_simulated) || a.policy_name.localeCompare(b.policy_name); }));
  });
  on('POST', '/api/internal-policies/upload-pdf', async function (req) {
    var f = req.form, file = f && f.get('pdf');
    if (!file) return json(400, { error: 'No PDF file uploaded' });
    await wait(2000);
    var name = (f.get('policy_name') || '').trim() || file.name.replace(/\.pdf$/i, '');
    var desc = 'Demo simulation of "' + file.name + '". In the live system the PDF text is extracted and reformatted by AI into a policy statement and numbered procedures.\n\nPROCEDURES:\n1. Extract the policy text from the uploaded PDF.\n2. Reorganise it into a statement and procedures without inventing content.\n3. Embed it so gap analysis checks new regulations against it.';
    var id = nextId('internal_policies', 'policy_id');
    DB.internal_policies.push({ policy_id: id, policy_name: name, description: desc, is_simulated: 0, last_updated: nowIso() });
    audit(1, 'POLICY_UPLOADED', 'internal_policies', id, 'Policy PDF uploaded: ' + name + ' (' + file.name + ', demo simulation)');
    save();
    return json(201, { message: 'Policy uploaded and formatted into statement + procedures. It will now be used in gap analysis.',
      policy_id: id, policy_name: name, chars_extracted: desc.length, formatted: true, pages: 1 });
  });
  on('POST', '/api/internal-policies', function (req) {
    var b = req.body || {};
    if (!b.policy_name || !b.description) return json(400, { error: 'policy_name and description are required' });
    var id = nextId('internal_policies', 'policy_id');
    DB.internal_policies.push({ policy_id: id, policy_name: b.policy_name, description: b.description, is_simulated: 0, last_updated: nowIso() });
    audit(b.user_id, 'POLICY_CREATED', 'internal_policies', id, 'Policy created: ' + b.policy_name);
    save();
    return json(201, { message: 'Policy created', policy_id: id });
  });
  function snapshotPolicy(ip, userId, reason) {
    var max = DB.policy_versions.filter(function (v) { return v.policy_id === ip.policy_id; })
      .reduce(function (m, v) { return Math.max(m, v.version_number); }, 0);
    DB.policy_versions.push({ version_id: nextId('policy_versions', 'version_id'), policy_id: ip.policy_id, policy_name: ip.policy_name,
      description: ip.description, version_number: max + 1, changed_by: userId || 1, change_reason: reason, created_at: nowIso() });
  }
  on('PUT', '/api/internal-policies/:id', function (req, p) {
    var b = req.body || {};
    if (b.policy_name === undefined && b.description === undefined) return json(400, { error: 'No fields to update' });
    var ip = find('internal_policies', 'policy_id', p.id);
    if (!ip) return json(404, { error: 'Policy not found' });
    snapshotPolicy(ip, b.user_id, b.change_reason || 'Manual update');
    if (b.policy_name !== undefined) ip.policy_name = b.policy_name;
    if (b.description !== undefined) ip.description = b.description;
    ip.last_updated = nowIso();
    audit(b.user_id, 'POLICY_UPDATED', 'internal_policies', p.id, 'Policy ' + p.id + ' updated');
    save();
    return json(200, { message: 'Policy updated', policy_id: p.id });
  });
  on('GET', '/api/internal-policies/:id/history', function (req, p) {
    var ip = find('internal_policies', 'policy_id', p.id);
    return json(200, {
      current: ip ? { policy_name: ip.policy_name, description: ip.description, last_updated: ip.last_updated } : null,
      history: DB.policy_versions.filter(function (v) { return v.policy_id === Number(p.id); })
        .sort(function (a, b) { return b.version_number - a.version_number; })
        .map(function (v) { return { version_id: v.version_id, version_number: v.version_number, policy_name: v.policy_name,
          description: v.description, change_reason: v.change_reason, created_at: v.created_at }; })
    });
  });
  on('DELETE', '/api/internal-policies/:id', function (req, p) {
    var ip = find('internal_policies', 'policy_id', p.id);
    if (!ip) return json(404, { error: 'Policy not found' });
    DB.internal_policies = DB.internal_policies.filter(function (x) { return x !== ip; });
    DB.policy_versions = DB.policy_versions.filter(function (v) { return v.policy_id !== ip.policy_id; });
    audit((req.body || {}).user_id, 'POLICY_DELETED', 'internal_policies', p.id, 'Policy deleted: ' + ip.policy_name);
    save();
    return json(200, { message: 'Policy deleted', policy_id: p.id });
  });

  // proposals.js
  on('GET', '/api/policy-proposals', function (req) {
    var status = req.query.get('status') || 'Pending';
    return json(200, DB.policy_proposals.filter(function (pp) { return pp.status === status; }).sort(byTimeDesc('created_at')).map(function (pp) {
      var row = copy(pp);
      var ids = String(pp.related_gap_ids || '').split(',').filter(Boolean).map(Number);
      row.related_gaps = DB.compliance_gaps.filter(function (g) { return ids.indexOf(g.gap_id) !== -1; })
        .map(function (g) { return { gap_id: g.gap_id, gap_description: g.gap_description }; });
      return row;
    }));
  });
  on('POST', '/api/policy-proposals/:id/accept', function (req, p) {
    var userId = (req.body || {}).user_id || 1;
    var pp = find('policy_proposals', 'proposal_id', p.id);
    if (!pp) return json(404, { error: 'Proposal not found' });
    if (pp.status !== 'Pending') return json(400, { error: 'Proposal already reviewed' });
    var policyId;
    if (pp.proposal_type === 'New Policy') {
      policyId = nextId('internal_policies', 'policy_id');
      DB.internal_policies.push({ policy_id: policyId, policy_name: pp.policy_name, description: pp.proposed_description, is_simulated: 0, last_updated: nowIso() });
      audit(userId, 'AI_POLICY_CREATED', 'internal_policies', policyId, 'Policy created from AI proposal #' + p.id + ': ' + pp.policy_name);
    } else {
      policyId = pp.target_policy_id;
      if (!policyId) return json(400, { error: 'No target policy specified for update' });
      var ip = find('internal_policies', 'policy_id', policyId);
      if (ip) {
        snapshotPolicy(ip, userId, 'AI proposal #' + p.id + ' accepted: ' + (pp.reasoning || '').substring(0, 100));
        ip.description = pp.proposed_description;
        ip.last_updated = nowIso();
      }
      audit(userId, 'AI_POLICY_UPDATED', 'internal_policies', policyId, 'Policy updated from AI proposal #' + p.id + ': ' + pp.policy_name);
    }
    pp.status = 'Accepted'; pp.reviewed_by = userId; pp.reviewed_at = nowIso();
    audit(userId, 'PROPOSAL_ACCEPTED', 'policy_proposals', p.id, 'Accepted proposal: ' + pp.policy_name);
    save();
    return json(200, { message: 'Proposal accepted and applied', policy_id: policyId });
  });
  on('POST', '/api/policy-proposals/:id/reject', function (req, p) {
    var userId = (req.body || {}).user_id || 1;
    var pp = find('policy_proposals', 'proposal_id', p.id);
    if (!pp || pp.status !== 'Pending') return json(404, { error: 'Proposal not found or already reviewed' });
    pp.status = 'Rejected'; pp.reviewed_by = userId; pp.reviewed_at = nowIso();
    audit(userId, 'PROPOSAL_REJECTED', 'policy_proposals', p.id, 'Rejected proposal #' + p.id);
    save();
    return json(200, { message: 'Proposal rejected' });
  });

  // audit.js
  on('GET', '/api/audit-logs', function (req) {
    var q = req.query;
    var userId = q.get('user_id'), action = (q.get('action_type') || '').toLowerCase(), table = q.get('target_table'),
      start = q.get('start_date'), end = q.get('end_date');
    return json(200, DB.audit_logs.filter(function (l) {
      if (userId && l.user_id !== Number(userId)) return false;
      if (action && l.action_type.toLowerCase().indexOf(action) === -1) return false;
      if (table && l.target_table !== table) return false;
      if (start && sgDate(l.timestamp) < start) return false;
      if (end && sgDate(l.timestamp) > end) return false;
      return true;
    }).map(function (l) {
      var u = find('users', 'user_id', l.user_id);
      if (!u) return null;
      return { log_id: l.log_id, username: u.username, user_id: l.user_id, action_type: l.action_type, target_table: l.target_table,
        target_id: l.target_id, description: l.description, timestamp: l.timestamp };
    }).filter(Boolean).sort(byTimeDesc('timestamp')));
  });
  on('GET', '/api/audit-logs/stats', function () {
    var AI = ['IMPACT_ASSESSED', 'TASK_AUTO_CREATED', 'LLM_CLUSTER_GAP_ANALYSIS', 'BULK_CLUSTER_ANALYSIS', 'POLICY_PROPOSED', 'GAP_AUTO_STATUS', 'AI_POLICY_CREATED', 'AI_POLICY_UPDATED'];
    var L = DB.audit_logs, weekAgo = sgDate(new Date(Date.now() - 7 * 86400000).toISOString());
    var count = function (fn) { return L.filter(fn).length; };
    var ai = count(function (l) { return AI.indexOf(l.action_type) !== -1; });
    return json(200, {
      total: L.length, this_week: count(function (l) { return sgDate(l.timestamp) >= weekAgo; }),
      ai_actions: ai, human_actions: L.length - ai,
      agents: {
        scraper: DB.regulations.length,
        assessor: String(count(function (l) { return l.action_type === 'IMPACT_ASSESSED'; })),
        analyzer: String(count(function (l) { return l.action_type === 'LLM_CLUSTER_GAP_ANALYSIS' || l.action_type === 'BULK_CLUSTER_ANALYSIS'; })),
        dispatcher: String(count(function (l) { return l.action_type === 'TASK_AUTO_CREATED'; })),
        advisor: String(count(function (l) { return l.action_type === 'POLICY_PROPOSED'; }))
      },
      logins: String(count(function (l) { return l.action_type === 'LOGIN'; })),
      status_updates: String(count(function (l) { return l.action_type.indexOf('STATUS_UPDATE') !== -1; }))
    });
  });
  on('GET', '/api/audit-logs/response-chain/:regId', function (req, p) {
    var r = find('regulations', 'reg_id', p.regId);
    if (!r) return json(404, { error: 'Regulation not found' });
    var changes = DB.regulation_changes.filter(function (c) { return c.reg_id === r.reg_id; }).sort(byTimeDesc('detected_at'))
      .map(function (c) { return { change_id: c.change_id, impact_score: c.impact_score, semantic_differences: c.semantic_differences, detected_at: c.detected_at }; });
    var alerts = DB.alerts.filter(function (a) { return a.reg_id === r.reg_id; }).sort(byTimeDesc('created_at'))
      .map(function (a) { return { alert_id: a.alert_id, severity_level: a.severity_level, status: a.status, created_at: a.created_at }; });
    var gaps = DB.compliance_gaps.filter(function (g) { return g.reg_id === r.reg_id; }).map(function (g) {
      var ip = find('internal_policies', 'policy_id', g.policy_id);
      return ip ? { gap_id: g.gap_id, gap_description: g.gap_description, status: g.status, identified_at: g.identified_at, policy_name: ip.policy_name } : null;
    }).filter(Boolean).sort(byTimeDesc('identified_at'));
    var tasks = [], seen = {};
    function addTask(t) { if (t && !seen[t.task_id]) { seen[t.task_id] = 1; tasks.push({ task_id: t.task_id, title: t.title, status: t.status, department: t.department, deadline: t.deadline }); } }
    alerts.forEach(function (a) { DB.task_alerts.filter(function (l) { return l.alert_id === a.alert_id; }).forEach(function (l) { addTask(find('tasks', 'task_id', l.task_id)); }); });
    gaps.forEach(function (g) { DB.task_gaps.filter(function (l) { return l.gap_id === g.gap_id; }).forEach(function (l) { addTask(find('tasks', 'task_id', l.task_id)); }); });
    return json(200, { regulation: { reg_id: r.reg_id, title: r.title, category: r.category }, changes: changes, alerts: alerts, gaps: gaps, tasks: tasks });
  });

  // server.js admin endpoints
  on('POST', '/api/admin/scrape', async function () {
    await wait(800);
    audit(1, 'SCRAPE_TRIGGERED', 'regulatory_sources', 0, 'Manual scrape triggered (demo simulation: no live sites contacted)');
    save();
    return json(200, { message: 'Scraper triggered (demo simulation). In the live system the Ingestion Agent now checks every active source for changes.' });
  });
  on('POST', '/api/admin/test-email', async function () {
    await wait(800);
    return json(200, { message: 'Demo simulation: summary digest email prepared (no email is sent from the demo).' });
  });

  // ---------- fetch interception ----------
  async function handle(url, init) {
    await ready;
    var method = ((init && init.method) || 'GET').toUpperCase();
    var path = url.pathname.slice(url.pathname.indexOf('/api/'));
    var req = { query: url.searchParams, body: {}, form: null };
    if (init && init.body) {
      if (typeof FormData !== 'undefined' && init.body instanceof FormData) req.form = init.body;
      else { try { req.body = JSON.parse(init.body); } catch (e) { req.body = {}; } }
    }
    for (var i = 0; i < routes.length; i++) {
      var rt = routes[i];
      if (rt.method !== method) continue;
      var m = path.match(rt.rx);
      if (!m) continue;
      var params = {};
      rt.keys.forEach(function (k, j) { params[k] = decodeURIComponent(m[j + 1]); });
      await wait(120 + Math.random() * 180); // feels like a real network round trip
      try { return await rt.handler(req, params); }
      catch (e) { console.error('[demo api]', e); return json(500, { error: e.message }); }
    }
    return json(404, { error: 'Not available in the demo: ' + method + ' ' + path });
  }

  window.fetch = function (input, init) {
    var raw = typeof input === 'string' ? input : (input && input.url) || '';
    var url;
    try { url = new URL(raw, location.href); } catch (e) { return realFetch(input, init); }
    if (url.origin === location.origin && url.pathname.indexOf('/api/') !== -1) return handle(url, init);
    return realFetch(input, init);
  };
})();
