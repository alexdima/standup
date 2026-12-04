/// <reference path="./declare/jquery.d.ts" />

define([
	'socketio'
], function (io) {
	'use strict';

	var socket = io.connect();
	var stage;
	var stats;
	var serverTimeOffset = 0;
	var meetingDurationSeconds = 60 * 60;
	var timelineItems = [];
	var hoveredMarker;
	var hoveredItems = [];
	var focusedMarker;

	$(function () {
		if (!window.ResizeObserver) {
			console.warn('Blobby alignment cannot account for scrollbar width: ResizeObserver is unavailable');
			return;
		}
		var stageElement = document.getElementById('stage');
		var progress = document.getElementById('meeting-progress');
		new window.ResizeObserver(function () {
			var scrollbarWidth = stageElement.offsetWidth - stageElement.clientWidth;
			progress.style.setProperty('--stage-scrollbar-width', scrollbarWidth + 'px');
			refreshAvatarPreviews();
		}).observe(stageElement);
	});

	// sync from server to client
	socket.on('sync', function (s) {
		stage = s.stage;
		stats = s.stats;
		serverTimeOffset = new Date().getTime() - s.time;

		render(stage);
	});

	setInterval(function () {
		if (stage && stage.current >= 0) {
			updateMeetingProgress(stage);
			updateTimeline(stage);
		}
		if (stage && stage.order[stage.current]) {
			var timing = speakerTiming(stage.order[stage.current]);
			$('#stage .list-row.active').toggleClass('over-time', timing.overTime);
			$('#stage .list-row.active .status').html(timing.status);
			updateBlobby(stage.order[stage.current], timing);
		}
	}, 1000);

	function updateMeetingProgress(stage) {
		var progress = document.getElementById('meeting-progress');
		var valueElement = document.getElementById('meeting-progress-value');
		var elapsed = 0;
		var label = 'Not started. 60 minutes planned.';
		var ended = stage.timeline && Number.isFinite(stage.timeline.endTime);
		if (stage.current >= 0) {
			if (Number.isFinite(stage.meetingStartTime)) {
				elapsed = Math.max(0, Math.floor((Date.now() - serverTimeOffset - stage.meetingStartTime) / 1000));
				label = toMMSS(elapsed) + ' elapsed of 60:00';
				if (elapsed > meetingDurationSeconds) {
					label += ' (over time)';
				}
			} else {
				elapsed = null;
				label = 'Meeting start time unavailable.';
			}
		} else if (ended) {
			if (Number.isFinite(stage.timeline.startTime)) {
				elapsed = Math.max(0, Math.floor((stage.timeline.endTime - stage.timeline.startTime) / 1000));
				label = 'Ended at ' + toMMSS(elapsed) + ' of 60:00';
			} else {
				elapsed = null;
				label = 'Ended. Duration unavailable.';
			}
		}
		var value = elapsed === null ? 0 : Math.min(elapsed, meetingDurationSeconds);
		progress.style.setProperty('--meeting-progress', stage.current >= 0 ? value / meetingDurationSeconds : 0);
		if (elapsed === null) {
			valueElement.removeAttribute('aria-valuenow');
		} else {
			valueElement.setAttribute('aria-valuenow', value);
		}
		valueElement.setAttribute('aria-valuetext', label);
		progress.title = label;
	}

	function renderTimeline(stage) {
		var turns = stage.timeline && Number.isFinite(timelineStart(stage)) ? stage.timeline.turns : [];
		var shared = 0;
		while (shared < turns.length && shared < timelineItems.length) {
			var previous = timelineItems[shared].turn;
			var current = turns[shared];
			if (previous.name !== current.name || previous.githubId !== current.githubId ||
				previous.startTime !== current.startTime || previous.priorTime !== current.priorTime) {
				break;
			}
			shared++;
		}
		while (timelineItems.length > shared) {
			var removed = timelineItems.pop();
			if (removed.marker === hoveredMarker) { clearAvatarPreview(); }
			if (removed.marker === focusedMarker) { focusedMarker = null; }
			removed.segment.remove();
			removed.marker.remove();
		}
		if (turns.length > shared) {
			var track = document.getElementById('meeting-timeline');
			var speakers = new Map(stage.order.map(function (actor) { return [actor.name, actor]; }));
			turns.slice(shared).forEach(function (turn) {
				var segment = document.createElement('span');
				segment.setAttribute('aria-hidden', 'true');
				var marker = document.createElement('span');
				marker.className = 'meeting-marker';
				marker.tabIndex = 0;
				marker.title = '';
				marker.setAttribute('role', 'img');
				var speaker = speakers.get(turn.name);
				var githubId = turn.githubId === undefined && speaker ? speaker.githubId : turn.githubId;
				marker.append(createMarkerAvatar(turn.name, githubId));
				marker.addEventListener('mouseenter', function () {
					clearAvatarPreview();
					hoveredMarker = marker;
					refreshAvatarPreviews();
				});
				marker.addEventListener('mouseleave', function () {
					if (marker === hoveredMarker) {
						clearAvatarPreview();
						refreshAvatarPreviews();
					}
				});
				marker.addEventListener('focus', function () {
					focusedMarker = marker;
					refreshAvatarPreviews();
				});
				marker.addEventListener('blur', function () { focusedMarker = null; });
				track.append(segment, marker);
				timelineItems.push({ turn: turn, segment: segment, marker: marker, githubId: githubId });
			});
		}
		updateTimeline(stage);
	}

	function createMarkerAvatar(name, githubId) {
		var avatar = document.createElement('span');
		avatar.className = 'meeting-marker-avatar';
		avatar.setAttribute('aria-hidden', 'true');
		avatar.textContent = name.trim().split(/\s+/).slice(0, 2).map(function (part) {
			return Array.from(part)[0] || '';
		}).join('').toUpperCase();
		if (githubId) {
			var photo = document.createElement('img');
			photo.alt = '';
			photo.addEventListener('error', function () { photo.remove(); });
			photo.src = githubAvatarUrl(githubId);
			avatar.append(photo);
		}
		return avatar;
	}

	function clearAvatarPreview() {
		if (!hoveredMarker) { return; }
		var group = hoveredMarker.querySelector('.meeting-marker-overlap');
		if (group) { group.remove(); }
		hoveredMarker = null;
		hoveredItems = [];
	}

	function refreshAvatarPreviews() {
		refreshHoveredAvatarPreview();
		if (focusedMarker && focusedMarker !== hoveredMarker && focusedMarker.matches(':focus-visible')) {
			positionAvatarPreview(focusedMarker, focusedMarker.lastElementChild);
		}
	}

	function refreshHoveredAvatarPreview() {
		var marker = hoveredMarker;
		if (!marker) { return; }
		var hit = marker.getBoundingClientRect();
		var overlaps = timelineItems.filter(function (item) {
			var bounds = item.marker.getBoundingClientRect();
			return bounds.left < hit.right && bounds.right > hit.left;
		});
		var group = marker.querySelector('.meeting-marker-overlap');
		if (overlaps.length < 2) {
			if (group) { group.remove(); }
			hoveredItems = [];
			positionAvatarPreview(marker, marker.lastElementChild);
			return;
		}
		if (!group) {
			group = document.createElement('span');
			group.className = 'meeting-marker-overlap';
			group.setAttribute('aria-hidden', 'true');
			marker.prepend(group);
		}
		if (overlaps.length !== hoveredItems.length || overlaps.some(function (item, index) {
			return item !== hoveredItems[index];
		})) {
			group.replaceChildren.apply(group, overlaps.map(function (item) {
				return createMarkerAvatar(item.turn.name, item.githubId);
			}));
			hoveredItems = overlaps;
		}
		positionAvatarPreview(marker, group);
	}

	function positionAvatarPreview(marker, preview) {
		var hit = marker.getBoundingClientRect();
		var panel = marker.closest('.panel').getBoundingClientRect();
		preview.style.maxWidth = (panel.width - 8) + 'px';
		var width = preview.offsetWidth;
		var height = preview.offsetHeight;
		var left = (hit.left + hit.right - width) / 2;
		var shift = Math.max(panel.left + 4 - left, Math.min(0, panel.right - 4 - left - width));
		preview.style.marginLeft = shift + 'px';
		var bottom = hit.top - 3;
		var sprite = document.getElementById('blobby').getBoundingClientRect();
		var coversSprite = left + shift < sprite.right && left + shift + width > sprite.left &&
			bottom > sprite.top && bottom - height < sprite.bottom;
		preview.classList.toggle('below', bottom - height < panel.top || coversSprite);
	}

	function timelineStart(stage) {
		return Number.isFinite(stage.timeline.startTime) ? stage.timeline.startTime : stage.meetingStartTime;
	}

	function updateTimeline(stage) {
		if (!timelineItems.length) { return; }
		var timeline = stage.timeline;
		var start = timelineStart(stage);
		var end = Number.isFinite(timeline.endTime) ? timeline.endTime : Date.now() - serverTimeOffset;
		var scale = Math.max(meetingDurationSeconds * 1000, end - start);
		timelineItems.forEach(function (item, index) {
			var turn = item.turn;
			var next = timelineItems[index + 1];
			var duration = Math.max(0, (next ? next.turn.startTime : end) - turn.startTime);
			var seconds = Math.floor((duration + turn.priorTime) / 1000);
			var status = actorStatus(turn.name, seconds);
			var position = (turn.startTime - start) / scale * 100 + '%';
			var width = duration / scale * 100 + '%';
			if (item.status !== status) {
				item.segment.className = 'meeting-segment status-' + status;
				item.marker.className = 'meeting-marker status-' + status;
				item.status = status;
			}
			if (item.position !== position) {
				item.segment.style.left = item.marker.style.left = position;
				item.position = position;
			}
			if (item.width !== width) {
				item.segment.style.width = width;
				item.width = width;
			}
			var label = turn.name + ' · ' + toMMSS((turn.startTime - start) / 1000) + ' into meeting · ' +
				toMMSS(duration / 1000) + ' this turn · ' + statusLabel(status);
			if (item.label !== label) {
				item.label = label;
				item.marker.setAttribute('aria-label', label);
			}
		});
		refreshAvatarPreviews();
	}

	function updateBlobby(actor, timing) {
		var pose = !actor ? 'setup'
			: timing.overTime ? 'warning'
			: timing.nearTime ? 'overtime'
			: actor.name === 'Endgame' ? 'endgame'
			: 'speaking';
		var blobby = $('#blobby');
		var src = '/blobby/' + pose + '.png';
		if (blobby.attr('src') !== src) {
			blobby.attr('src', src);
		}
	}

	window.goto = function (idx) {
		stage.current = Math.max(0, Math.min(idx, stage.order.length));
		render(stage);
		socket.emit('goto', idx);
	}

	window.toggleDiscussionSlot = function (idx) {
		stage.order[idx].discussionSlot = !stage.order[idx].discussionSlot
		socket.emit('toggleDiscussionSlot', idx);
	}

	function render(stage) {
		var standupRunning = stage && stage.current >= 0;
		var currentSpeaker = stage.order[stage.current];
		var timing = currentSpeaker && speakerTiming(currentSpeaker);
		updateBlobby(currentSpeaker, timing);
		updateMeetingProgress(stage);
		renderTimeline(stage);

		// Buttons
		$('#start').prop('disabled', standupRunning);
		$('#stop').prop('disabled', !standupRunning);
		$('#next').prop('disabled', !standupRunning || stage.current + 1 >= stage.order.length);
		$('#previous').prop('disabled', !standupRunning || stage.current <= 0);

		function renderSpeaker(index, actor) {
			var avatar = '';
			var name = actor.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
				.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
			var stageIcon = actor.name === 'Team Leads'
				? '<span class="codicon codicon-person-voice" aria-hidden="true"></span>'
				: actor.name === 'Endgame'
					? '<span class="codicon codicon-flag" aria-hidden="true"></span>'
					: '';
			var demoTag = standupRunning && actor.discussionSlot ? ' <span class="demo-tag">demo</span>' : '';
			var label = '<span class="speaker-label" title="' + name + '">' + name + '</span>';

			if (actor.githubId) {
				avatar = '<img class="avatar" alt="" src="' + githubAvatarUrl(actor.githubId) + '" />';
			}
			if (standupRunning && index !== stage.current) {
				return '<h4>' + avatar + stageIcon + '<button type="button" class="speaker-name" title="' + name + '">' + name + '</button>' + demoTag + '</h4>';
			} else {
				if (index === stage.current || index === 0) {
					return (standupRunning ? '' : '<span class="checkbox-placeholder"></span>') + '<h4>' + avatar + stageIcon + label + demoTag + '</h4>';
				} else {
					return [
						'<input class="monaco-checkbox" type="checkbox" value="checked" title="Demo" aria-label="' + name + ' has a demo" onclick="toggleDiscussionSlot(' + index + ')"' + (actor.discussionSlot ? ' checked' : '') + '>',
						'<h4>' + avatar + stageIcon + label + '</h4>'
					].join('\n');
				}
			}
		}

		// Stage
		var stageList = stage.order.map(function (actor, index) {
			var averageLabel = '';
			var selectable = standupRunning && index !== stage.current;
			var rowClass = 'list-row' + (selectable ? ' selectable' : '');
			var rowAction = selectable ? ' onclick="goto(' + index + ')"' : '';
			if (stats && stats[actor.name]) {
				var actorStats = stats[actor.name];
				var standupCount = actorStats.standupCount;
				var speakTime = actorStats.speakTime;
				if (standupCount) {
					var average = toMMSS(speakTime / standupCount / 1000);
					averageLabel = '<span class="average" title="Average speaking time"><span class="codicon codicon-history" role="img" aria-label="Average speaking time"></span><span>' + average + '</span></span>';
				}
			}

			// Active Speaker
			if (index === stage.current) {
				return [
					'<div class="' + rowClass + ' active' + (timing.overTime ? ' over-time' : '') + '" role="listitem" aria-current="true">',
					renderSpeaker(index, actor),
					'<span class="stats">' + averageLabel + '<span class="status">' + timing.status + '</span></span>',
					'</div>'
				].join('\n');
			}

			// Previous speaker
			else if (actor.stopTime) {
				var spoken = Math.floor((actor.stopTime - actor.startTime) / 1000);

				return [
					'<div class="' + rowClass + ' spoken" role="listitem"' + rowAction + '>',
					renderSpeaker(index, actor),
					'<span class="stats">' + averageLabel + '<span class="status">' + statusIcon(actorStatus(actor.name, spoken)) + '<span class="badge">' + toMMSS(spoken) + '</span></span></span>',
					'</div>'
				].join('\n');
			}

			// Future speakers
			return '<div class="' + rowClass + '" role="listitem"' + rowAction + '>' + renderSpeaker(index, actor) + '</div>';
		});

		$('#stage').empty();
		$('#stage').html(stageList.join('\n'));
	}

	// Actions
	$('#start').on('click', function () {
		stage.current = 0;
		stage.meetingStartTime = Date.now() - serverTimeOffset;
		stage.timeline = null;
		render(stage);
		socket.emit('start');
	});

	$('#previous').on('click', function () {
		stage.current = Math.max(stage.current - 1, 0);
		render(stage);
		socket.emit('previous');
	});

	$('#next').on('click', function () {
		stage.current = Math.min(stage.current + 1, stage.order.length);
		render(stage);
		socket.emit('next');
	});

	$('#stop').on('click', function () {
		stage.current = -1;
		stage.order.forEach(function (actor) {
			delete actor.discussionSlot;
		});
		render(stage);
		socket.emit('stop');
	});

	// Helper
	function githubAvatarUrl(id) {
		return 'https://avatars.githubusercontent.com/u/' + encodeURIComponent(id);
	}

	function speakerStatus(seconds) {
		return seconds > 180 ? 'error' : seconds > 150 ? 'warning' : 'ok';
	}

	function actorStatus(name, seconds) {
		return speakerStatus(name.indexOf('Team Lead') >= 0 ? 0 : seconds);
	}

	function statusLabel(status) {
		return status === 'error' ? 'Over time' : status === 'warning' ? 'Nearly out of time' : 'On time';
	}

	function statusIcon(status) {
		if (status === 'error') {
			return '<span class="codicon codicon-error status-error" title="Over time" aria-label="Over time"></span>';
		} else if (status === 'warning') {
			return '<span class="codicon codicon-warning status-warning" title="Nearly out of time" aria-label="Nearly out of time"></span>';
		}
		return '<span class="codicon codicon-pass-filled status-ok" title="On time" aria-label="On time"></span>';
	}

	function speakerTiming(actor) {
		var seconds = Math.max(0, Math.floor((Date.now() - actor.startTime - serverTimeOffset) / 1000));
		seconds = isNaN(seconds) ? 0 : seconds;
		var status = actorStatus(actor.name, seconds);
		return {
			overTime: status === 'error',
			nearTime: status === 'warning',
			status: statusIcon(status) + '<span class="badge">' + toMMSS(seconds) + '</span>'
		};
	}

	function format(value) {
		var args = [];
		for (var _i = 0; _i < (arguments.length - 1); _i++) {
			args[_i] = arguments[_i + 1];
		}
		if (args.length === 0) {
			return value;
		}

		var str = value;
		var len = args.length;
		for (var i = 0; i < len; i++) {
			str = str.replace(new RegExp('\\{' + i + '\\}', 'g'), args[i]);
		}

		return str;
	}

	function toMMSS(t) {
		var sec_num = parseInt(t, 10); // don't forget the second param
		var minutes = Math.floor(sec_num / 60);
		var seconds = sec_num - (minutes * 60);

		if (minutes < 10) { minutes = "0" + minutes; }
		if (seconds < 10) { seconds = "0" + seconds; }
		var time = minutes + ':' + seconds;

		return time;
	}
});