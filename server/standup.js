
'use strict';

var fs = require('fs');
var path = require('path');

var db = require('./db');
var utils = require('./utils');
var config = require('../config');
var pendingStageActions = [];

function serializeStageAction(action) {
	return function () {
		var args = Array.prototype.slice.call(arguments);
		var callback = args.pop();
		args.push(function (err, result) {
			try {
				callback(err, result);
			} finally {
				pendingStageActions.shift();
				if (pendingStageActions.length) {
					pendingStageActions[0]();
				}
			}
		});
		pendingStageActions.push(function () { action.apply(null, args); });
		if (pendingStageActions.length === 1) {
			pendingStageActions[0]();
		}
	};
}

exports.init = function (callback) {
	db.needsReinit(function (err, needsReinit) {
		if (err) {
			return callback(err);
		}

		if (needsReinit) {
			db.getStage(function (err, stage) {
				if (err) {
					return callback(err);
				}

				var finishedTimeline = stage && stage.current === -1 ? stage.timeline : null;
				db.reinit(function (err) {
					if (err) {
						return callback(err);
					}

					return reset(finishedTimeline, function (err) {
						return err ? callback(err) : callback(null, true);
					});
				});
			});
		} else {
			return callback(null, false);
		}
	});
};

function reset(timeline, c) {
	var order = utils.clone(config.users)
		.sort(function (a, b) {
			return a.name.localeCompare(b.name);
		});;

	// Boss is always first
	order.unshift({
		name: 'Team Leads'
	});

	// Endgame at the end
	order.push({
		name: 'Endgame'
	});

	return db.setStage(-1, order, null, timeline, c);
}

function recordTurn(timeline, presenter, now) {
	// startTime on a speaker includes earlier speaking time; the timeline uses wall-clock turn boundaries.
	timeline = timeline || { turns: [] };
	timeline.turns.push({
		name: presenter.name,
		githubId: presenter.githubId || null,
		startTime: now,
		priorTime: now - presenter.startTime
	});
	return timeline;
}

function moveToSpeaker(stage, next, callback) {
	var now = Date.now();
	stage.order[stage.current].stopTime = now;
	var presenter = stage.order[next];
	presenter.startTime = presenter.stopTime ? now - (presenter.stopTime - presenter.startTime) : now;
	var timeline = Number.isFinite(stage.meetingStartTime) ? recordTurn(stage.timeline, presenter, now) : null;
	return db.setStage(next, stage.order, stage.meetingStartTime, timeline, callback);
}

exports.start = serializeStageAction(function (callback) {
	db.isRunning(function (err, isRunning) {
		if (err) {
			return callback(err);
		}

		if (isRunning) {
			return callback(new Error("Cannot start a running standup"));
		}

		db.getStage(function (err, stage) {
			if (err) {
				return callback(err);
			}

			// Team lead slot
			var teamLeadSlot = stage.order.splice(0, 1)[0];
			// Endgame slot
			var endgameSlot = stage.order.pop();

			// Discussion Slot
			var discussionSlot = [];
			stage.order.forEach(function (element) {
				if (element.discussionSlot) {
					discussionSlot.push(element);
				}
			});
			discussionSlot = utils.shuffleArray(discussionSlot)

			// Status Slot
			var statusSlot = [];
			stage.order.forEach(function (element) {
				if (!element.discussionSlot) {
					statusSlot.push(element);
				}
			});
			statusSlot = utils.shuffleArray(statusSlot)

			stage.order = [teamLeadSlot];;
			discussionSlot.forEach(function (element) {
				stage.order.push(element);
			});
			statusSlot.forEach(function (element) {
				stage.order.push(element);
			});
			stage.order.push(endgameSlot);

			var meetingStartTime = Date.now();
			stage.order[0].startTime = meetingStartTime;

			return db.setStage(0, stage.order, meetingStartTime, recordTurn(null, stage.order[0], meetingStartTime), callback);
		});
	});
});

exports.previous = serializeStageAction(function (callback) {
	db.isRunning(function (err, isRunning) {
		if (err) {
			return callback(err);
		}

		if (!isRunning) {
			return callback(new Error("Cannot previous on a not running standup"));
		}

		var stage = db.getStage(function (err, stage) {
			if (err) {
				return callback(err);
			}

			if (stage && stage.current - 1 >= 0) {

				// Previous
				return moveToSpeaker(stage, stage.current - 1, callback);
			}

			return callback(new Error("Already at the end"));
		});
	});
});

exports.next = serializeStageAction(function (callback) {
	db.isRunning(function (err, isRunning) {
		if (err) {
			return callback(err);
		}

		if (!isRunning) {
			return callback(new Error("Cannot next on a not running standup"));
		}

		var stage = db.getStage(function (err, stage) {
			if (err) {
				return callback(err);
			}

			if (stage && stage.current + 1 < stage.order.length) {

				var current = stage.order[stage.current];
				var talked = new Date().getTime() - current.startTime;
				return db.addStatistics(current, talked, function (err) {
					if (err) {
						return callback(err);
					}

					// Next
					return moveToSpeaker(stage, stage.current + 1, callback);
				});
			}

			return callback(new Error("Already at the end"));
		});
	});
});

exports.stop = serializeStageAction(function (callback) {
	db.getStage(function (err, stage) {
		if (err) {
			return callback(err);
		}

		if (!stage || stage.current < 0) {
			return callback(new Error("Cannot stop a not running standup"));
		}

		var current = stage.order[stage.current];
		var endTime = Date.now();
		var talked = endTime - current.startTime;
		var timeline = {
			turns: stage.timeline ? stage.timeline.turns : [],
			startTime: stage.meetingStartTime,
			endTime: endTime
		};
		function finish(err) {
			if (err) {
				return callback(err);
			}
			return reset(timeline, function (err) {
				return err ? callback(err) : callback(null, true);
			});
		}

		// Statistics (only if speaker did not get skipped by checking for 5 seconds talk time)
		if (talked > 5000) {
			return db.addStatistics(current, talked, finish);
		}
		return finish();
	});
});

exports.goto = serializeStageAction(function (idx, callback) {
	db.isRunning(function (err, isRunning) {
		if (err) {
			return callback(err);
		}

		if (!isRunning) {
			return callback(new Error("Cannot next on a not running standup"));
		}

		var stage = db.getStage(function (err, stage) {
			if (err) {
				return callback(err);
			}

			var next = Math.max(0, Math.min(idx, stage.order.length - 1));
			if (stage.current !== next) {

				var current = stage.order[stage.current];
				var talked = new Date().getTime() - current.startTime;
				return db.addStatistics(current, talked, function (err) {
					if (err) {
						return callback(err);
					}

					// Next
					return moveToSpeaker(stage, next, callback);
				});
			}

			return callback(new Error("Already at the end"));
		});
	});
});

exports.toggleDiscussionSlot = serializeStageAction(function (idx, callback) {
	function toggleDiscussionSlot(stage, idx, c) {

		idx = Math.max(0, Math.min(idx, stage.order.length - 1));
		if (stage.order[idx].discussionSlot) {
			delete stage.order[idx].discussionSlot;
		} else {
			stage.order[idx].discussionSlot = true;
		}

		return db.setStage(-1, stage.order, null, stage.timeline, c);
	}

	db.isRunning(function (err, isRunning) {
		if (err) {
			return callback(err);
		}

		if (isRunning) {
			return callback(new Error("Cannot toggle discussion slot on a running standup"));
		}

		db.getStage(function (err, stage) {
			if (err) {
				return callback(err);
			}

			if (stage) {
				// Toggle
				return toggleDiscussionSlot(stage, idx, callback);
			}

			return callback(new Error("Already at the end"));
		});
	});
});