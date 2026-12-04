'use strict';

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var test = require('node:test');
var vm = require('vm');

var config = require('../../config');
var db = require('../db');
var standup = require('../standup');

function call(fn) {
	var args = Array.prototype.slice.call(arguments, 1);
	return new Promise(function (resolve, reject) {
		args.push(function (err, result) {
			if (err) {
				reject(err);
			} else {
				resolve(result);
			}
		});
		fn.apply(null, args);
	});
}

function startDb(dbPath) {
	return new Promise(function (resolve, reject) {
		db.startup(function (err) {
			if (err) {
				reject(err);
			} else {
				resolve();
			}
		}, dbPath);
	});
}

test('checked participants stay marked during play and reset on stop', async function (t) {
	var directory = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-demo-'));
	var dbPath = path.join(directory, 'db.json');
	var originalUsers = config.users;
	config.users = [
		{ name: 'First Demo', githubId: 456 },
		{ name: 'Status Only' },
		{ name: 'Second Demo' }
	];
	t.after(function () {
		config.users = originalUsers;
		if (fs.existsSync(dbPath)) {
			fs.unlinkSync(dbPath);
		}
		fs.rmdirSync(directory);
	});

	await startDb(dbPath);
	await call(standup.init);
	var stage = await call(db.getStage);
	var names = stage.order.map(function (actor) { return actor.name; });
	await call(standup.toggleDiscussionSlot, names.indexOf('First Demo'));
	await call(standup.toggleDiscussionSlot, names.indexOf('Status Only'));
	await call(standup.toggleDiscussionSlot, names.indexOf('Status Only'));
	await call(standup.toggleDiscussionSlot, names.indexOf('Second Demo'));
	var beforeStart = Date.now();
	await call(standup.start);

	// Verify the saved stage survives a database reload.
	await startDb(dbPath);
	stage = await call(db.getStage);
	assert.strictEqual(stage.current, 0);
	assert.strictEqual(stage.order[0].name, 'Team Leads');
	var meetingStartTime = stage.meetingStartTime;
	assert.ok(meetingStartTime >= beforeStart && meetingStartTime <= Date.now());
	assert.strictEqual(meetingStartTime, stage.order[0].startTime);
	assert.deepStrictEqual(stage.timeline.turns, [{ name: 'Team Leads', githubId: null, startTime: meetingStartTime, priorTime: 0 }]);
	assert.strictEqual(stage.order[stage.order.length - 1].name, 'Endgame');
	assert.deepStrictEqual(stage.order.slice(1, 3).map(function (actor) {
		return actor.name;
	}).sort(), ['First Demo', 'Second Demo']);
	assert.ok(stage.order[1].discussionSlot);
	assert.ok(stage.order[2].discussionSlot);
	assert.strictEqual(stage.order[3].name, 'Status Only');
	assert.ok(!stage.order[3].discussionSlot);

	await call(standup.goto, 1);
	assert.strictEqual((await call(db.getStage)).meetingStartTime, meetingStartTime);
	await call(standup.next);
	stage = await call(db.getStage);
	assert.strictEqual(stage.meetingStartTime, meetingStartTime);
	assert.ok(stage.order[1].discussionSlot);
	assert.ok(stage.order[2].discussionSlot);
	var firstDemo = stage.order[1].name;
	var secondDemo = stage.order[2].name;
	await call(standup.previous);
	stage = await call(db.getStage);
	assert.strictEqual(stage.meetingStartTime, meetingStartTime);
	assert.deepStrictEqual(stage.timeline.turns.map(function (turn) { return turn.name; }), [
		'Team Leads', firstDemo, secondDemo, firstDemo
	]);
	assert.strictEqual(stage.timeline.turns[3].priorTime, stage.timeline.turns[2].startTime - stage.timeline.turns[1].startTime);

	await call(standup.stop);
	stage = await call(db.getStage);
	assert.strictEqual(stage.current, -1);
	assert.strictEqual(stage.meetingStartTime, null);
	assert.strictEqual(stage.timeline.startTime, meetingStartTime);
	assert.ok(stage.timeline.endTime >= stage.timeline.turns[3].startTime);
	assert.strictEqual(stage.timeline.turns.find(function (turn) { return turn.name === 'First Demo'; }).githubId, 456);
	assert.ok(stage.order.every(function (actor) {
		return !actor.discussionSlot;
	}));
	var finished = stage.timeline;
	var saved = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
	saved.reinit.configMtime = 0;
	fs.writeFileSync(dbPath, JSON.stringify(saved));
	config.users = config.users.filter(function (actor) { return actor.name !== 'First Demo'; });
	config.users.push({ name: 'New Participant' });
	await startDb(dbPath);
	assert.strictEqual(await call(standup.init), true);
	stage = await call(db.getStage);
	assert.ok(stage.order.some(function (actor) { return actor.name === 'New Participant'; }));
	assert.deepStrictEqual(stage.timeline, finished, 'Refreshing the roster keeps the last finished meeting');
	assert.ok(!stage.order.some(function (actor) { return actor.name === 'First Demo'; }));

	await call(standup.toggleDiscussionSlot, 1);
	assert.strictEqual((await call(db.getStage)).timeline.turns.length, 4, 'Preparing the next meeting keeps the finished timeline');
	await call(standup.start);
	assert.strictEqual((await call(db.getStage)).timeline.turns.length, 1, 'Starting a new meeting clears old turns');
	await Promise.all([call(standup.next), call(standup.next)]);
	stage = await call(db.getStage);
	assert.strictEqual(stage.current, 2);
	assert.deepStrictEqual(stage.timeline.turns.map(function (turn) { return turn.name; }),
		stage.order.slice(0, 3).map(function (actor) { return actor.name; }), 'Overlapping Next actions record two distinct turns');
	await call(db.setStage, stage.current, stage.order, undefined, undefined);
	await call(standup.next);
	stage = await call(db.getStage);
	assert.strictEqual(stage.current, 3);
	assert.strictEqual(stage.timeline, null, 'A pre-upgrade meeting cannot record a turn without its start time');
	await call(standup.stop);
	stage = await call(db.getStage);
	assert.deepStrictEqual(stage.timeline.turns, []);
	assert.ok(Number.isFinite(stage.timeline.endTime), 'Stopping a pre-upgrade meeting still records its end time');
});

test('play renders demo badges, average times, and live status updates', function () {
	var elements = {};
	var socketHandlers = {};
	var tick;
	var resizeBlobby;
	var observedStage;
	var stageElement = { offsetWidth: 100, clientWidth: 100 };
	var progress = {
		setAttribute: function (name, value) { this[name] = String(value); },
		removeAttribute: function (name) { delete this[name]; },
		style: {
			setProperty: function (name, value) { this[name] = String(value); }
		}
	};
	var track = {
		children: [],
		append: function () { this.children.push.apply(this.children, arguments); }
	};
	var now = Date.now();
	function FakeDate() { return new Date(now); }
	FakeDate.now = function () { return now; };
	var socket = {
		on: function (event, handler) {
			socketHandlers[event] = handler;
		},
		emit: function () {}
	};
	var browser = {
		window: {
			ResizeObserver: function (callback) {
				resizeBlobby = callback;
				this.observe = function (element) { observedStage = element; };
			}
		},
		document: {
			getElementById: function (id) {
				if (id === 'stage') { return stageElement; }
				if (id === 'meeting-progress' || id === 'meeting-progress-value') { return progress; }
				if (id === 'meeting-timeline') { return track; }
				return null;
			},
			createElement: function () {
				return {
					style: {},
					children: [],
					handlers: {},
					remove: function () { track.children.splice(track.children.indexOf(this), 1); },
					append: function (child) { this.children.push(child); },
					setAttribute: function (name, value) { this[name] = value; },
					addEventListener: function (name, handler) { this.handlers[name] = handler; }
				};
			}
		},
		Date: FakeDate,
		define: function (dependencies, factory) {
			factory({ connect: function () { return socket; } });
		},
		setInterval: function (callback) {
			tick = callback;
		},
		$: function (selector) {
			if (typeof selector === 'function') {
				selector();
				return;
			}
			if (!elements[selector]) {
				elements[selector] = {
					handlers: {},
					writes: 0,
					prop: function () { return this; },
					attr: function (name, value) {
						if (value === undefined) { return this[name]; }
						this[name] = value;
						this.writes++;
						return this;
					},
					empty: function () { this.writes++; this.content = ''; return this; },
					html: function (value) { this.writes++; this.content = value; return this; },
					toggleClass: function (name, value) { this[name] = value; return this; },
					on: function (event, handler) { this.handlers[event] = handler; return this; }
				};
			}
			return elements[selector];
		}
	};
	var mainPath = path.join(__dirname, '../../client/main.js');
	vm.runInNewContext(fs.readFileSync(mainPath, 'utf8'), browser, { filename: mainPath });

	assert.strictEqual(observedStage, stageElement);
	stageElement.clientWidth = 90;
	resizeBlobby();
	assert.strictEqual(progress.style['--stage-scrollbar-width'], '10px');
	stageElement.clientWidth = 100;
	resizeBlobby();
	assert.strictEqual(progress.style['--stage-scrollbar-width'], '0px');

	function heading(name) {
		return elements['#stage'].content.match(/<h4>[\s\S]*?<\/h4>/g).filter(function (value) {
			return value.indexOf(name) !== -1;
		})[0];
	}

	function row(name) {
		return elements['#stage'].content.match(/<div class="list-row[\s\S]*?<\/div>/g).filter(function (value) {
			return value.indexOf(name) !== -1;
		})[0];
	}

	var demo = { name: 'Demo Person', discussionSlot: true, githubId: 123 };
	var status = { name: 'Status Person' };
	var stage = { current: -1, order: [{ name: 'Team Leads' }, demo, status, { name: 'Endgame' }] };
	socketHandlers.sync({ stage: stage, time: now });

	assert.strictEqual(elements['#blobby'].src, '/blobby/setup.png');
	assert.match(heading('Team Leads'), /class="codicon codicon-person-voice" aria-hidden="true"/);
	assert.match(heading('Endgame'), /class="codicon codicon-flag" aria-hidden="true"/);
	assert.doesNotMatch(heading('Demo Person'), /codicon-(?:person-voice|flag)/);
	assert.match(elements['#stage'].content, /onclick="toggleDiscussionSlot\(1\)" checked/);
	assert.doesNotMatch(heading('Demo Person'), /<span\b[^>]*>demo<\/span>/);

	var idleWrites = elements['#stage'].writes;
	tick();
	tick();
	assert.strictEqual(elements['#stage'].writes, idleWrites, 'idle ticks must leave rows and checkboxes intact');

	elements['#start'].handlers.click();
	assert.strictEqual(elements['#blobby'].src, '/blobby/speaking.png');
	assert.strictEqual(progress.style['--meeting-progress'], '0');
	assert.strictEqual(progress['aria-valuetext'], '00:00 elapsed of 60:00');
	assert.match(heading('Team Leads'), /class="codicon codicon-person-voice" aria-hidden="true"/);
	assert.match(heading('Endgame'), /class="codicon codicon-flag" aria-hidden="true"/);
	assert.match(heading('Demo Person'), /Demo Person<\/button> <span\b[^>]*>demo<\/span>/);
	assert.doesNotMatch(heading('Status Person'), /<span\b[^>]*>demo<\/span>/);
	assert.doesNotMatch(row('Team Leads'), /class="average"/);

	browser.window.goto(1);
	assert.strictEqual(elements['#blobby'].src, '/blobby/speaking.png');
	assert.match(heading('Team Leads'), /class="codicon codicon-person-voice" aria-hidden="true"/);
	assert.match(heading('Demo Person'), /Demo Person<\/span> <span\b[^>]*>demo<\/span>/);

	demo.startTime = now - 3000;
	demo.stopTime = now - 1000;
	status.startTime = now;
	stage.current = 2;
	socketHandlers.sync({
		stage: stage,
		stats: { 'Demo Person': { standupCount: 2, speakTime: 15000 } },
		time: now
	});
	var playingWrites = elements['#stage'].writes;
	var averages = elements['#stage'].content.match(/<span class="average"[\s\S]*?<\/span><\/span>/g);
	assert.strictEqual(averages.length, 1);
	averages.forEach(function (average) {
		assert.match(average, /title="Average speaking time"/);
		assert.match(average, /class="codicon codicon-history" role="img" aria-label="Average speaking time"/);
		assert.doesNotMatch(average, />avg\b/);
	});
	assert.match(averages[0], />00:07<\/span><\/span>$/);
	assert.doesNotMatch(row('Status Person'), /class="average"/);
	assert.match(row('Status Person'), /class="status"/);
	tick();
	assert.strictEqual(elements['#stage'].writes, playingWrites, 'timer ticks must not replace speaker rows');
	assert.match(elements['#stage .list-row.active .status'].content, /status-ok/);
	assert.match(elements['#stage .list-row.active .status'].content, /<span class="badge">00:00<\/span>/);
	status.startTime = now - 180500;
	tick();
	assert.match(elements['#stage .list-row.active .status'].content, /status-warning/);
	assert.strictEqual(elements['#stage .list-row.active']['over-time'], false);
	assert.strictEqual(elements['#blobby'].src, '/blobby/overtime.png');
	status.startTime = now - 181500;
	tick();
	assert.strictEqual(elements['#stage .list-row.active']['over-time'], true);
	assert.strictEqual(elements['#blobby'].src, '/blobby/warning.png');
	var poseWrites = elements['#blobby'].writes;
	status.startTime = now - 182500;
	tick();
	assert.match(elements['#stage .list-row.active .status'].content, /status-error/);
	assert.match(elements['#stage .list-row.active .status'].content, /<span class="badge">03:02<\/span>/);
	assert.strictEqual(elements['#stage .list-row.active']['over-time'], true);
	assert.strictEqual(elements['#blobby'].writes, poseWrites, 'timer ticks must not reload the same pose');
	status.startTime = now - 183500;
	tick();
	assert.strictEqual(elements['#stage .list-row.active']['over-time'], true, 'overtime must stay set so the CSS pulse is not restarted each second');
	status.startTime = now - 3599000;
	tick();
	assert.match(elements['#stage .list-row.active .status'].content, /<span class="badge">59:59<\/span>/);
	status.startTime = now - 3600000;
	tick();
	assert.match(elements['#stage .list-row.active .status'].content, /<span class="badge">60:00<\/span>/);
	assert.strictEqual(elements['#stage'].writes, playingWrites);
	assert.match(heading('Demo Person'), /Demo Person<\/button> <span\b[^>]*>demo<\/span>/);
	assert.doesNotMatch(heading('Status Person'), /<span\b[^>]*>demo<\/span>/);

	status.startTime = now - 181500;
	socketHandlers.sync({
		stage: stage,
		stats: {
			'Demo Person': { standupCount: 0, speakTime: 0 },
			'Status Person': { standupCount: 1, speakTime: 0 }
		},
		time: now
	});
	assert.doesNotMatch(row('Demo Person'), /class="average"/);
	assert.match(row('Status Person'), /^<div class="list-row active over-time"/);
	assert.match(row('Status Person'), /class="average"[\s\S]*?>00:00<\/span><\/span>/);

	demo.startTime = now - 3666000;
	demo.stopTime = now - 1000;
	socketHandlers.sync({
		stage: stage,
		stats: { 'Demo Person': { standupCount: 2, speakTime: 7330000 } },
		time: now
	});
	assert.match(row('Demo Person'), /class="average"[\s\S]*?>61:05<\/span><\/span>/);
	assert.match(row('Demo Person'), /class="badge">61:05<\/span>/);

	stage.current = 0;
	stage.order[0].startTime = now - 181500;
	socketHandlers.sync({ stage: stage, time: now });
	assert.doesNotMatch(row('Team Leads'), /class="list-row active over-time"/);
	tick();
	assert.strictEqual(elements['#stage .list-row.active']['over-time'], false);
	assert.strictEqual(elements['#blobby'].src, '/blobby/speaking.png', 'Team Leads are exempt from timing warnings');

	browser.window.goto(3);
	assert.strictEqual(elements['#blobby'].src, '/blobby/endgame.png');
	var serverNow = now - 17000;
	stage.meetingStartTime = serverNow - 30 * 60 * 1000;
	stage.timeline = { turns: [
		{ name: 'Team Leads', startTime: stage.meetingStartTime, priorTime: 0 },
		{ name: 'Demo Person', startTime: stage.meetingStartTime + 170000, priorTime: 0 },
		{ name: 'Status Person', startTime: serverNow - 151000, priorTime: 0 }
	] };
	stage.order[0].stopTime = stage.order[0].startTime + 240000;
	socketHandlers.sync({ stage: stage, time: serverNow });
	assert.strictEqual(progress.style['--meeting-progress'], '0.5', 'A late join uses the server clock and meeting start');
	assert.strictEqual(progress['aria-valuenow'], '1800');
	assert.strictEqual(progress.title, '30:00 elapsed of 60:00');
	assert.match(row('Team Leads'), /status-ok/, 'Completed Team Leads rows retain the live timing exemption');
	assert.deepStrictEqual(track.children.filter(function (_, index) { return index % 2 === 0; })
		.map(function (segment) { return segment.className; }), [
		'meeting-segment status-ok', 'meeting-segment status-error', 'meeting-segment status-warning'
	]);
	var currentMarker = track.children[5];
	assert.strictEqual(track.children[3].children[0].children[0].src, 'https://avatars.githubusercontent.com/u/123');
	assert.strictEqual(currentMarker.tabIndex, 0);
	assert.strictEqual(currentMarker.children[0].textContent, 'SP', 'Speakers without photos show initials');
	assert.strictEqual(currentMarker.className, 'meeting-marker status-warning');
	assert.match(currentMarker['aria-label'], /^Status Person.*02:31 this turn.*Nearly out of time$/);
	now += 30000;
	tick();
	assert.strictEqual(track.children[5], currentMarker, 'Ticks must preserve marker focus');
	assert.strictEqual(track.children[4].className, 'meeting-segment status-error');
	assert.strictEqual(currentMarker.className, 'meeting-marker status-error');
	assert.match(currentMarker['aria-label'], /03:01 this turn.*Over time$/);
	browser.window.goto(0);
	assert.strictEqual(progress['aria-valuenow'], '1830', 'Returning to an earlier speaker does not rewind Blobby');
	now += 29.5 * 60 * 1000;
	tick();
	assert.strictEqual(progress.style['--meeting-progress'], '1');
	assert.strictEqual(progress['aria-valuetext'], '60:00 elapsed of 60:00');
	now += 1000;
	tick();
	assert.strictEqual(progress.style['--meeting-progress'], '1');
	assert.strictEqual(progress['aria-valuenow'], '3600');
	assert.strictEqual(progress['aria-valuetext'], '60:01 elapsed of 60:00 (over time)');
	assert.strictEqual(parseFloat(track.children[4].style.left) + parseFloat(track.children[4].style.width), 100);
	stage.timeline = { turns: stage.timeline.turns.concat([
		{ name: 'Team Leads', startTime: now - 17000, priorTime: 170000 }
	]) };
	socketHandlers.sync({ stage: stage, time: now - 17000 });
	assert.strictEqual(track.children.length, 8);
	assert.strictEqual(track.children[5], currentMarker, 'Syncing a new turn keeps existing marker nodes');
	elements['#stop'].handlers.click();
	assert.strictEqual(elements['#blobby'].src, '/blobby/setup.png');
	assert.strictEqual(progress.style['--meeting-progress'], '0');
	assert.match(progress['aria-valuetext'], /Not started/);
	assert.match(elements['#stage'].content, /onclick="toggleDiscussionSlot\(1\)">/);

	socketHandlers.sync({
		stage: { current: -1, order: [{ name: 'Team Leads' }, { name: 'Demo Person' }, { name: 'Endgame' }],
			timeline: { turns: stage.timeline.turns, startTime: stage.meetingStartTime, endTime: now - 17000 } },
		time: now
	});
	assert.doesNotMatch(heading('Demo Person'), /<span\b[^>]*>demo<\/span>/);
	assert.strictEqual(track.children.length, 8);
	assert.strictEqual(track.children[5], currentMarker, 'Stopping keeps existing marker nodes');
	assert.strictEqual(progress['aria-valuetext'], 'Ended at 60:01 of 60:00');
	var archived = {
		current: -1,
		order: [{ name: 'Team Leads' }],
		timeline: { startTime: now - 1000, endTime: now, turns: [
			{ name: 'Former Participant', githubId: 456, startTime: now - 1000, priorTime: 0 }
		] }
	};
	socketHandlers.sync({ stage: archived, time: now });
	assert.strictEqual(track.children[1].children[0].children[0].src, 'https://avatars.githubusercontent.com/u/456',
		'An archived turn keeps its photo even when the roster has changed');

	socketHandlers.sync({ stage: { current: 0, order: [{ name: 'Team Leads' }] }, time: now });
	assert.strictEqual(track.children.length, 0, 'A different meeting removes old markers');
	assert.strictEqual(progress['aria-valuenow'], undefined, 'A meeting started before the upgrade must not show a fabricated time');
	var legacyTimeline = { turns: [{ name: 'Team Leads', startTime: now - 1000, priorTime: 0 }] };
	socketHandlers.sync({ stage: { current: 0, order: [{ name: 'Team Leads' }], timeline: legacyTimeline }, time: now });
	assert.strictEqual(track.children.length, 0, 'Partial legacy data must not expose unlabeled, focusable markers');
	legacyTimeline.endTime = now;
	socketHandlers.sync({ stage: { current: -1, order: [{ name: 'Team Leads' }], timeline: legacyTimeline }, time: now });
	assert.strictEqual(progress['aria-valuetext'], 'Ended. Duration unavailable.');
});
