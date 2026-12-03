"use strict";
/**
 * The preset that writes the changelog entry of one release.
 *
 * The default preset of conventional-changelog takes the range of the entry
 * from the last tag that is reachable from the branch. The tags of this
 * repository live on `main`, and `main` is not an ancestor of `develop`, so
 * the last reachable tag is an old one and every entry aggregates the
 * changes of every release since it: the entry of 1.1.532 held 125 bullets
 * of 70 releases.
 *
 * This preset pins the range instead. The release script writes the commit
 * of the previous release into `PI_CHANGELOG_FROM` and its tag into
 * `PI_CHANGELOG_PREVIOUS_TAG`. The tag of the new release comes from the
 * version of the entry itself. Without those variables the preset behaves
 * exactly like the default one.
 *
 * The format of the entries does not change: the preset of
 * conventional-changelog-conventionalcommits writes them, and it is the same
 * module that standard-version loads. Only the range and the comparison link
 * are pinned.
 */

const path = require("node:path");

/** The commit the entry starts at: the release before the new one. */
const FROM = process.env.PI_CHANGELOG_FROM;
/** The tag of the release before the new one: the start of the comparison. */
const PREVIOUS_TAG = process.env.PI_CHANGELOG_PREVIOUS_TAG;

/**
 * The preset that writes the entries, the way standard-version loads it.
 *
 * The module is resolved through standard-version, because that is where the
 * version of conventional-changelog-conventionalcommits that writes the
 * format of this repository lives.
 *
 * @returns {string} the path of the preset.
 */
function conventionalPresetPath() {
	const standardVersionDir = path.dirname(require.resolve("standard-version"));
	return require.resolve("conventional-changelog-conventionalcommits", {
		paths: [standardVersionDir],
	});
}

/**
 * Pin the range of the entry and the comparison of its heading.
 *
 * @param {object} options The options of the preset.
 * @returns {object} the options with the range and the comparison pinned.
 */
function pinRange(options) {
	if (!options) return options;
	const pinned = { ...options };
	if (!FROM) return pinned;
	pinned.gitRawCommitsOpts = {
		...(options.gitRawCommitsOpts || {}),
		from: FROM,
	};
	if (!PREVIOUS_TAG) return pinned;

	const writerOpts = { ...(options.writerOpts || {}) };
	const inner = writerOpts.finalizeContext;
	writerOpts.finalizeContext = (context, ...rest) => {
		const result =
			typeof inner === "function" ? inner(context, ...rest) : context;
		// The version of the release is the context of the entry, so the
		// comparison ends at the tag of the release that is prepared.
		result.previousTag = PREVIOUS_TAG;
		result.currentTag = `v${context.version}`;
		result.linkCompare = true;
		return result;
	};
	pinned.writerOpts = writerOpts;
	return pinned;
}

/**
 * The preset that writes the entries, the way the loader of conventional-
 * changelog loads it.
 *
 * The loader of conventional-changelog@3 loads a preset that is named by a
 * path and calls it with a node-style callback. The preset of
 * conventional-changelog-conventionalcommits answers both conventions, and
 * this one does the same: the pin has to be in place before the callback is
 * answered, because the loader keeps the answer as it is.
 *
 * @param {object|Function} config The configuration of the preset, or the
 * callback the loader answers with.
 * @returns {Promise<object>|undefined} the pinned options.
 */
module.exports = function preset(config) {
	const presetPath = conventionalPresetPath();
	const conventional = require(presetPath);
	if (typeof config === "function") {
		conventional((error, options) => {
			if (error) {
				config(error);
				return;
			}
			config(null, pinRange(options));
		});
		return undefined;
	}
	return Promise.resolve(conventional(config || {})).then(pinRange);
};
