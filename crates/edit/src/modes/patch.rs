//! `patch` mode: JSON `edits[]` of `{op, rename?, diff?}` hunks against one
//! path. Port of `packages/coding-agent/src/edit/modes/patch.ts`.

use std::{cell::OnceCell, fmt::Write, sync::Arc};

use crate::{
	diff_string::{
		BlockContextSource, DiffHunk, LineDiff, generate_diff_string, normalize_create_content,
		parse_diff_hunks,
	},
	engine::{
		EditMode, FileOp, FileOpIntent, HeaderKind, Inspection, ModeEngine, PreviewFile, Resolved,
		StagedFile,
	},
	error::{EditError, Rejection},
	files::{FileRead, FileSource, persist_new},
	fuzzy::{
		ContextLineResult, ContextMatchStrategy, FindMatchOptions, SequenceMatchStrategy,
		SequenceSearchResult, find_closest_sequence_match, find_context_line, find_match,
		seek_sequence, strip_comment_prefix,
	},
	scan::{digits, space},
	store::EditStore,
	stream_json::{ArgSnapshot, EditEntry},
	text::{
		adjust_indentation, convert_leading_tabs_to_spaces, count_leading_whitespace,
		get_leading_whitespace, js_trim, js_trim_end, normalize_for_fuzzy, normalize_to_lf,
		normalize_unicode,
	},
};

const AMBIGUITY_HINT_WINDOW: usize = 200;
const MATCH_PREVIEW_CONTEXT: usize = 2;
const MATCH_PREVIEW_MAX_LEN: usize = 80;

/// Patch operation selected by an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
	/// Create a complete file from `diff`.
	Create,
	/// Delete an existing file.
	Delete,
	/// Apply unified hunks to an existing file.
	Update,
}

impl Operation {
	fn parse(value: Option<&str>) -> Result<Self, EditError> {
		match value.unwrap_or("update") {
			"create" => Ok(Self::Create),
			"delete" => Ok(Self::Delete),
			"update" => Ok(Self::Update),
			other => Err(EditError::apply(format!("Invalid patch operation: {other}"))),
		}
	}
}

/// One normalized single-file patch request.
pub struct PatchInput<'a> {
	/// Authored source path.
	pub path:        &'a str,
	/// Requested file operation.
	pub op:          Operation,
	/// Optional update destination.
	pub rename:      Option<&'a str>,
	/// Full create content or update hunks.
	pub diff:        Option<&'a str>,
	/// Codex `apply_patch` placement: complete old/context lines must match
	/// exactly or after whitespace/Unicode normalization. Repeated lines bind
	/// to the first match at or after the previous hunk.
	pub first_match: bool,
}

/// JSON patch mode engine.
pub struct PatchEngine {
	/// Whether inexact hunk placement is allowed.
	pub allow_fuzzy:     bool,
	/// Minimum confidence for character-level fallback matching.
	pub fuzzy_threshold: f64,
	/// See [`PatchInput::first_match`].
	pub first_match:     bool,
}

#[derive(Debug, Clone)]
struct Replacement {
	start_index: usize,
	old_len:     usize,
	new_lines:   Vec<String>,
}

#[derive(Debug, Clone)]
struct HunkVariant {
	old_lines:            Vec<String>,
	new_lines:            Vec<String>,
	context_line_indices: Vec<(usize, usize)>,
}

fn numbered_line(line: &str) -> Option<(u32, &str)> {
	let (number, rest) = digits(line.trim_start())?;
	if number.len() > 6 {
		return None;
	}
	let body = space(rest)?;
	let body = if body.is_empty() {
		// One whitespace char separates the number; a wholly blank payload
		// still needs a second char, just as a numbered display row does.
		let (last, _) = rest.char_indices().next_back()?;
		if last == 0 {
			return None;
		}
		&rest[last..]
	} else {
		body
	};
	Some((number.parse().ok()?, body))
}

fn has_line_number_prefixes(hunk: &DiffHunk) -> bool {
	let mut lines = 0_usize;
	let mut numbers = 0_usize;
	let mut sequential = 0_usize;
	let mut previous = None;
	for line in hunk.old_lines.iter().chain(&hunk.new_lines) {
		if line.trim().is_empty() {
			continue;
		}
		lines += 1;
		if let Some((number, _)) = numbered_line(line) {
			sequential += usize::from(previous.is_some_and(|value| number == value + 1));
			previous = Some(number);
			numbers += 1;
		}
	}
	lines >= 2
		&& numbers >= 2_usize.max((lines * 6).div_ceil(10))
		&& (numbers < 3 || sequential >= 1_usize.max(numbers - 2))
}

fn line_number_variant(hunk: &DiffHunk) -> Option<HunkVariant> {
	if !has_line_number_prefixes(hunk) {
		return None;
	}
	let strip =
		|line: &String| numbered_line(line).map_or_else(|| line.clone(), |(_, body)| body.to_owned());
	Some(HunkVariant {
		old_lines:            hunk.old_lines.iter().map(strip).collect(),
		new_lines:            hunk.new_lines.iter().map(strip).collect(),
		context_line_indices: hunk.context_line_indices.clone(),
	})
}

fn is_blank_line(line: &str) -> bool {
	js_trim(line).is_empty()
}

fn equal_trimmed(left: &[String], right: &[String]) -> bool {
	left.len() == right.len()
		&& left
			.iter()
			.zip(right)
			.all(|(a, b)| js_trim(a) == js_trim(b))
}

fn indent_char(lines: &[String]) -> char {
	lines
		.iter()
		.find_map(|line| get_leading_whitespace(line).chars().next())
		.unwrap_or(' ')
}

fn apply_indent_delta(lines: &[String], delta: isize, indent: char) -> Vec<String> {
	lines
		.iter()
		.map(|line| {
			if is_blank_line(line) {
				return line.clone();
			}
			if delta > 0 {
				return format!("{}{}", indent.to_string().repeat(delta as usize), line);
			}
			let remove = (-delta) as usize;
			let remove = remove.min(count_leading_whitespace(line));
			line[remove..].to_owned()
		})
		.collect()
}

// Context locates an edit but never supplies replacement bytes, including
// when indentation or punctuation differs from the matched file.
fn map_added_lines(
	actual: &[String],
	new_lines: &[String],
	context_line_indices: &[(usize, usize)],
	mut map_added: impl FnMut(usize, &String) -> String,
) -> Vec<String> {
	let mut context = context_line_indices.iter().peekable();
	new_lines
		.iter()
		.enumerate()
		.map(|(index, line)| {
			if let Some(&&(old_index, new_index)) = context.peek()
				&& new_index == index
			{
				context.next();
				return actual[old_index].clone();
			}
			map_added(index, line)
		})
		.collect()
}

fn adjust_lines_indentation(
	pattern: &[String],
	actual: &[String],
	new_lines: &[String],
	context_line_indices: &[(usize, usize)],
) -> Vec<String> {
	if pattern.is_empty() || actual.is_empty() || new_lines.is_empty() || pattern == actual {
		return new_lines.to_vec();
	}
	if equal_trimmed(pattern, new_lines) {
		return map_added_lines(actual, new_lines, context_line_indices, |_, line| line.clone());
	}

	let pattern_tab_only = pattern
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains(' '));
	let actual_space_only = actual
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains('\t'));
	let pattern_space_only = pattern
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains('\t'));
	let actual_tab_only = actual
		.iter()
		.filter(|line| !is_blank_line(line))
		.all(|line| !get_leading_whitespace(line).contains(' '));
	let pattern_mixed = pattern.iter().any(|line| {
		let ws = get_leading_whitespace(line);
		ws.contains(' ') && ws.contains('\t')
	});
	let actual_mixed = actual.iter().any(|line| {
		let ws = get_leading_whitespace(line);
		ws.contains(' ') && ws.contains('\t')
	});
	if !pattern_mixed && !actual_mixed && pattern_tab_only && actual_space_only {
		let mut ratio = None;
		let mut consistent = true;
		for (old, found) in pattern.iter().zip(actual) {
			if is_blank_line(old) || is_blank_line(found) {
				continue;
			}
			let old_indent = count_leading_whitespace(old);
			let found_indent = count_leading_whitespace(found);
			if old_indent == 0 {
				continue;
			}
			if !found_indent.is_multiple_of(old_indent) {
				consistent = false;
				break;
			}
			let next = found_indent / old_indent;
			if ratio.is_some_and(|value| value != next) {
				consistent = false;
				break;
			}
			ratio = Some(next);
		}
		if consistent && ratio.is_some_and(|value| value > 0) {
			let ratio = ratio.unwrap();
			let valid = pattern.iter().zip(actual).all(|(old, found)| {
				is_blank_line(old)
					|| is_blank_line(found)
					|| get_leading_whitespace(old).is_empty()
					|| count_leading_whitespace(found) == count_leading_whitespace(old) * ratio
			});
			if valid {
				return map_added_lines(actual, new_lines, context_line_indices, |_, line| {
					convert_leading_tabs_to_spaces(line, ratio)
				});
			}
		}
	}

	if !pattern_mixed && !actual_mixed && pattern_space_only && actual_tab_only {
		let mut samples = std::collections::BTreeMap::<usize, usize>::new();
		let mut consistent = true;
		for (old, found) in pattern.iter().zip(actual) {
			if is_blank_line(old) || is_blank_line(found) {
				continue;
			}
			let spaces = count_leading_whitespace(old);
			let tabs = count_leading_whitespace(found);
			if tabs == 0 {
				continue;
			}
			if samples
				.insert(tabs, spaces)
				.is_some_and(|prior| prior != spaces)
			{
				consistent = false;
				break;
			}
		}
		if consistent && !samples.is_empty() {
			let (width, offset) = if samples.len() == 1 {
				let (&tabs, &spaces) = samples.first_key_value().unwrap();
				(
					spaces
						.checked_div(tabs)
						.filter(|_| spaces.is_multiple_of(tabs)),
					0_isize,
				)
			} else {
				let mut values = samples.iter();
				let (&tabs_a, &spaces_a) = values.next().unwrap();
				let (&tabs_b, &spaces_b) = values.next().unwrap();
				let tabs_delta = tabs_b as isize - tabs_a as isize;
				let spaces_delta = spaces_b as isize - spaces_a as isize;
				if tabs_delta != 0 && spaces_delta > 0 && spaces_delta % tabs_delta == 0 {
					let width = spaces_delta / tabs_delta;
					let offset = spaces_a as isize - tabs_a as isize * width;
					let valid = width > 0
						&& samples
							.iter()
							.all(|(&tabs, &spaces)| tabs as isize * width + offset == spaces as isize);
					(valid.then_some(width as usize), offset)
				} else {
					(None, 0)
				}
			};
			if let Some(width) = width.filter(|width| *width > 0) {
				return map_added_lines(actual, new_lines, context_line_indices, |_, line| {
					if is_blank_line(line) {
						return line.clone();
					}
					let spaces = count_leading_whitespace(line);
					if spaces == 0 {
						return line.clone();
					}
					let adjusted = spaces as isize - offset;
					if adjusted < 0 {
						return line.clone();
					}
					let tabs = adjusted as usize / width;
					let remainder = adjusted as usize - tabs * width;
					format!("{}{}{}", "\t".repeat(tabs), " ".repeat(remainder), &line[spaces..])
				});
			}
		}
	}

	let mut deltas = pattern
		.iter()
		.zip(actual)
		.filter(|(a, b)| !is_blank_line(a) && !is_blank_line(b))
		.map(|(a, b)| count_leading_whitespace(b) as isize - count_leading_whitespace(a) as isize);
	let delta = deltas
		.next()
		.filter(|first| deltas.all(|value| value == *first));
	let pattern_min = pattern
		.iter()
		.filter(|line| !is_blank_line(line))
		.map(|line| count_leading_whitespace(line))
		.min()
		.unwrap_or(0);
	let mut by_content = std::collections::HashMap::<String, Vec<&String>>::new();
	for line in actual.iter().filter(|line| !is_blank_line(line)) {
		by_content
			.entry(js_trim(line).to_owned())
			.or_default()
			.push(line);
	}
	let mut used = std::collections::HashMap::<String, usize>::new();
	let indent = indent_char(actual);
	map_added_lines(actual, new_lines, context_line_indices, |line_index, line| {
		if is_blank_line(line) {
			return line.clone();
		}
		let trimmed = js_trim(line).to_owned();
		if let Some(matches) = by_content.get(&trimmed) {
			if matches.len() == 1 {
				return (*matches[0]).clone();
			}
			if matches.iter().any(|candidate| candidate.as_str() == line) {
				return line.clone();
			}
			let index = used.entry(trimmed).or_default();
			if let Some(found) = matches.get(*index) {
				*index += 1;
				return (**found).clone();
			}
		}
		if pattern.len() == new_lines.len()
			&& let (Some(pattern_line), Some(actual_line)) =
				(pattern.get(line_index), actual.get(line_index))
			&& !is_blank_line(pattern_line)
			&& !is_blank_line(actual_line)
		{
			let local_delta = count_leading_whitespace(actual_line) as isize
				- count_leading_whitespace(pattern_line) as isize;
			if local_delta != 0
				&& count_leading_whitespace(line) == count_leading_whitespace(pattern_line)
			{
				return apply_indent_delta(std::slice::from_ref(line), local_delta, indent).remove(0);
			}
		}
		if let Some(delta) = delta.filter(|value| *value != 0)
			&& count_leading_whitespace(line) == pattern_min
		{
			return apply_indent_delta(std::slice::from_ref(line), delta, indent).remove(0);
		}
		line.clone()
	})
}

#[allow(clippy::suspicious_operation_groupings, reason = "paired index bounds are intentional")]
fn trim_common_context(
	old: &[String],
	new: &[String],
	context_line_indices: &[(usize, usize)],
) -> Option<HunkVariant> {
	let mut start = 0;
	let mut old_end = old.len();
	let mut new_end = new.len();
	for &(old_index, new_index) in context_line_indices {
		if old_index != start || new_index != start {
			break;
		}
		start += 1;
	}
	for &(old_index, new_index) in context_line_indices[start..].iter().rev() {
		if old_index + 1 != old_end || new_index + 1 != new_end {
			break;
		}
		old_end -= 1;
		new_end -= 1;
	}
	if start == 0 && old_end == old.len() && new_end == new.len() {
		return None;
	}
	let old_lines = old[start..old_end].to_vec();
	let new_lines = new[start..new_end].to_vec();
	(!old_lines.is_empty() || !new_lines.is_empty()).then_some(HunkVariant {
		old_lines,
		new_lines,
		context_line_indices: context_line_indices
			.iter()
			.filter(|&&(old_index, _)| old_index >= start && old_index < old_end)
			.map(|&(old_index, new_index)| (old_index - start, new_index - start))
			.collect(),
	})
}

fn drop_context_lines(
	old: &[String],
	new: &[String],
	context_line_indices: &[(usize, usize)],
	removed: &[usize],
) -> Option<HunkVariant> {
	if removed.is_empty() {
		return None;
	}
	let mut old_lines = Vec::with_capacity(old.len() - removed.len());
	let mut new_lines = Vec::with_capacity(new.len() - removed.len());
	let mut old_start = 0;
	let mut new_start = 0;
	for &context_index in removed {
		let (old_index, new_index) = context_line_indices[context_index];
		old_lines.extend_from_slice(&old[old_start..old_index]);
		new_lines.extend_from_slice(&new[new_start..new_index]);
		old_start = old_index + 1;
		new_start = new_index + 1;
	}
	old_lines.extend_from_slice(&old[old_start..]);
	new_lines.extend_from_slice(&new[new_start..]);
	let mut removed_count = 0;
	let context_line_indices = context_line_indices
		.iter()
		.enumerate()
		.filter_map(|(index, &(old_index, new_index))| {
			if removed.get(removed_count) == Some(&index) {
				removed_count += 1;
				None
			} else {
				Some((old_index - removed_count, new_index - removed_count))
			}
		})
		.collect();
	Some(HunkVariant { old_lines, new_lines, context_line_indices })
}

fn collapse_consecutive_shared(
	old: &[String],
	new: &[String],
	context_line_indices: &[(usize, usize)],
) -> Option<HunkVariant> {
	let removed = context_line_indices
		.windows(2)
		.enumerate()
		.filter(|(_, pair)| {
			pair[0].0 + 1 == pair[1].0
				&& pair[0].1 + 1 == pair[1].1
				&& old[pair[0].0] == old[pair[1].0]
		})
		.map(|(index, _)| index + 1)
		.collect::<Vec<_>>();
	drop_context_lines(old, new, context_line_indices, &removed)
}

fn collapse_repeated_blocks(
	old: &[String],
	new: &[String],
	context_line_indices: &[(usize, usize)],
) -> Option<HunkVariant> {
	let mut removed = Vec::new();
	let mut start = 0;
	while start < context_line_indices.len() {
		let mut end = start + 1;
		while end < context_line_indices.len()
			&& context_line_indices[end - 1].0 + 1 == context_line_indices[end].0
			&& context_line_indices[end - 1].1 + 1 == context_line_indices[end].1
		{
			end += 1;
		}
		if end - start < 4 {
			start = end;
			continue;
		}
		let mut retained = (start..end).collect::<Vec<_>>();
		let mut index = 0;
		while index < retained.len() {
			let mut collapsed = false;
			for size in (2..=(retained.len() - index) / 2).rev() {
				if (0..size).all(|offset| {
					old[context_line_indices[retained[index + offset]].0]
						== old[context_line_indices[retained[index + size + offset]].0]
				}) {
					removed.extend(retained.drain(index + size..index + size * 2));
					collapsed = true;
					break;
				}
			}
			if !collapsed {
				index += 1;
			}
		}
		start = end;
	}
	removed.sort_unstable();
	drop_context_lines(old, new, context_line_indices, &removed)
}

fn fallback_variants(hunk: &DiffHunk, aggressive: bool) -> Vec<HunkVariant> {
	// Only authored context may be discarded. Equal +/- rows are still edits.
	let mut variants = Vec::new();
	let trimmed = trim_common_context(&hunk.old_lines, &hunk.new_lines, &hunk.context_line_indices);
	if let Some(value) = &trimmed {
		variants.push(value.clone());
	}
	let base_old = trimmed
		.as_ref()
		.map_or(hunk.old_lines.as_slice(), |value| value.old_lines.as_slice());
	let base_new = trimmed
		.as_ref()
		.map_or(hunk.new_lines.as_slice(), |value| value.new_lines.as_slice());
	let base_context = trimmed
		.as_ref()
		.map_or(hunk.context_line_indices.as_slice(), |value| value.context_line_indices.as_slice());
	let deduped = collapse_consecutive_shared(base_old, base_new, base_context);
	if let Some(value) = &deduped {
		variants.push(value.clone());
	}
	let collapse_old = deduped
		.as_ref()
		.map_or(base_old, |value| value.old_lines.as_slice());
	let collapse_new = deduped
		.as_ref()
		.map_or(base_new, |value| value.new_lines.as_slice());
	let collapse_context = deduped
		.as_ref()
		.map_or(base_context, |value| value.context_line_indices.as_slice());
	if aggressive
		&& let Some(value) = collapse_repeated_blocks(collapse_old, collapse_new, collapse_context)
	{
		variants.push(value);
	}
	variants
}

const fn sequence_strategy_label(strategy: SequenceMatchStrategy) -> &'static str {
	match strategy {
		SequenceMatchStrategy::Exact => "exact",
		SequenceMatchStrategy::TrimTrailing => "trim-trailing",
		SequenceMatchStrategy::Trim => "trim",
		SequenceMatchStrategy::CommentPrefix => "comment-prefix",
		SequenceMatchStrategy::Unicode => "unicode",
		SequenceMatchStrategy::Prefix => "prefix",
		SequenceMatchStrategy::Substring => "substring",
		SequenceMatchStrategy::Fuzzy => "fuzzy",
		SequenceMatchStrategy::FuzzyDominant => "fuzzy-dominant",
		SequenceMatchStrategy::Character => "character",
	}
}

const fn context_strategy_label(strategy: ContextMatchStrategy) -> &'static str {
	match strategy {
		ContextMatchStrategy::Exact => "exact",
		ContextMatchStrategy::Trim => "trim",
		ContextMatchStrategy::Unicode => "unicode",
		ContextMatchStrategy::Prefix => "prefix",
		ContextMatchStrategy::Substring => "substring",
		ContextMatchStrategy::Fuzzy => "fuzzy",
	}
}

fn sequence_preview(lines: &[&str], index: usize) -> String {
	let start = index.saturating_sub(MATCH_PREVIEW_CONTEXT);
	let end = lines.len().min(index + MATCH_PREVIEW_CONTEXT + 1);
	lines[start..end]
		.iter()
		.enumerate()
		.map(|(offset, line)| {
			let truncated = if line.chars().count() > MATCH_PREVIEW_MAX_LEN {
				format!(
					"{}…",
					line
						.chars()
						.take(MATCH_PREVIEW_MAX_LEN - 1)
						.collect::<String>()
				)
			} else {
				(*line).to_owned()
			};
			format!("  {} | {truncated}", start + offset + 1)
		})
		.collect::<Vec<_>>()
		.join("\n")
}

fn sequence_previews(
	lines: &[&str],
	indices: Option<&[usize]>,
	count: Option<usize>,
) -> Option<String> {
	let indices = indices.filter(|value| !value.is_empty())?;
	let mut output = indices
		.iter()
		.map(|index| sequence_preview(lines, *index))
		.collect::<Vec<_>>()
		.join("\n\n");
	if let Some(count) = count
		&& count > indices.len()
	{
		let _ = write!(output, " (showing first {} of {})", indices.len(), count);
	}
	Some(output)
}

fn find_sequence_with_hint(
	lines: &[&str],
	pattern: &[&str],
	current: usize,
	hint: Option<usize>,
	eof: bool,
	allow_fuzzy: bool,
) -> SequenceSearchResult {
	let primary = seek_sequence(lines, pattern, current, eof, allow_fuzzy);
	if primary.match_count.is_some_and(|count| count > 1)
		&& hint.is_some_and(|value| value != current)
	{
		let hinted = seek_sequence(lines, pattern, hint.unwrap(), eof, allow_fuzzy);
		if hinted.index.is_some() || hinted.match_count.is_some_and(|count| count > 1) {
			return hinted;
		}
	}
	if primary.index.is_some() || primary.match_count.is_some_and(|count| count > 1) {
		return primary;
	}
	if let Some(hint) = hint.filter(|value| *value != current) {
		let hinted = seek_sequence(lines, pattern, hint, eof, allow_fuzzy);
		if hinted.index.is_some() || hinted.match_count.is_some_and(|count| count > 1) {
			return hinted;
		}
	}
	if current != 0 {
		let from_start = seek_sequence(lines, pattern, 0, eof, allow_fuzzy);
		if from_start.index.is_some() || from_start.match_count.is_some_and(|count| count > 1) {
			return from_start;
		}
	}
	primary
}

fn attempt_sequence_fallback(
	lines: &[&str],
	hunk: &DiffHunk,
	current: usize,
	hint: Option<usize>,
	allow_fuzzy: bool,
	aggressive: bool,
	variants: &OnceCell<Vec<HunkVariant>>,
) -> Option<usize> {
	if hunk.old_lines.is_empty() {
		return None;
	}
	let pattern = hunk
		.old_lines
		.iter()
		.map(String::as_str)
		.collect::<Vec<_>>();
	let result = find_sequence_with_hint(lines, &pattern, current, hint, false, allow_fuzzy);
	if let Some(found) = result
		.index
		.filter(|_| result.match_count.unwrap_or(1) <= 1)
	{
		return Some(found);
	}
	for variant in variants.get_or_init(|| fallback_variants(hunk, aggressive)) {
		if variant.old_lines.is_empty() {
			continue;
		}
		let pattern = variant
			.old_lines
			.iter()
			.map(String::as_str)
			.collect::<Vec<_>>();
		let result = find_sequence_with_hint(lines, &pattern, current, hint, false, allow_fuzzy);
		if result.match_count.unwrap_or(1) <= 1
			&& let Some(found) = result.index
		{
			return Some(found);
		}
	}
	None
}

fn space_hierarchy(
	lines: &[&str],
	parts: &[&str],
	start: usize,
	allow_fuzzy: bool,
) -> Option<ContextLineResult> {
	if parts.len() < 2 {
		return None;
	}
	let outer = parts[..parts.len() - 1].join(" ");
	let inner = parts[parts.len() - 1];
	let outer_result = find_context_line(lines, &outer, start, allow_fuzzy, false);
	if outer_result.match_count.is_some_and(|count| count > 1) {
		return Some(ContextLineResult { index: None, ..outer_result });
	}
	let outer_index = outer_result.index?;
	let inner_result = find_context_line(lines, inner, outer_index + 1, allow_fuzzy, false);
	if inner_result.index.is_some() {
		return Some(if inner_result.match_count.is_some_and(|count| count > 1) {
			ContextLineResult {
				match_count: Some(1),
				match_indices: inner_result.index.map(|index| vec![index]),
				..inner_result
			}
		} else {
			inner_result
		});
	}
	if inner_result.match_count.is_some_and(|count| count > 1) {
		return Some(ContextLineResult {
			match_count: Some(1),
			match_indices: inner_result
				.index
				.map(|index| vec![index])
				.or_else(|| inner_result.match_indices.clone()),
			..inner_result
		});
	}
	Some(inner_result)
}

fn find_hierarchical_context(
	lines: &[&str],
	context: &str,
	start: usize,
	hint: Option<usize>,
	allow_fuzzy: bool,
) -> ContextLineResult {
	let parts = context
		.split('\n')
		.map(js_trim)
		.filter(|part| !part.is_empty())
		.collect::<Vec<_>>();
	if parts.len() > 1 {
		let mut current = start;
		for (index, part) in parts.iter().enumerate() {
			let last = index + 1 == parts.len();
			let result = find_context_line(lines, part, current, allow_fuzzy, false);
			if last
				&& (result.index.is_none() || result.match_count.is_some_and(|count| count > 1))
				&& let Some(hint_start) = hint
					.map(|value| value.saturating_sub(1))
					.filter(|value| *value >= current)
			{
				let hinted = find_context_line(lines, part, hint_start, allow_fuzzy, false);
				if hinted.index.is_some() {
					return ContextLineResult {
						match_count: Some(1),
						match_indices: hinted.index.map(|i| vec![i]),
						..hinted
					};
				}
			}
			let Some(found) = result.index else {
				return result;
			};
			if result.match_count.is_some_and(|count| count > 1) {
				return ContextLineResult { index: None, ..result };
			}
			if last {
				return result;
			}
			current = found + 1;
		}
	}

	let space_parts = context.split_whitespace().collect::<Vec<_>>();
	let has_signature = context
		.chars()
		.any(|ch| matches!(ch, '(' | ')' | '{' | '}' | '[' | ']'));
	if !has_signature
		&& space_parts.len() > 2
		&& let Some(result) = space_hierarchy(lines, &space_parts, start, allow_fuzzy)
		&& (result.index.is_some() || result.match_count.is_some_and(|count| count > 1))
	{
		return result;
	}

	let mut result = find_context_line(lines, context, start, allow_fuzzy, false);
	if (result.index.is_none() || result.match_count.is_some_and(|count| count > 1))
		&& let Some(hint) = hint
	{
		let hinted = find_context_line(lines, context, hint.saturating_sub(1), allow_fuzzy, false);
		if hinted.index.is_some() {
			return ContextLineResult {
				match_count: Some(1),
				match_indices: hinted.index.map(|i| vec![i]),
				..hinted
			};
		}
	}
	if result.index.is_some() && result.match_count.unwrap_or(0) <= 1 {
		return result;
	}
	if result.match_count.is_some_and(|count| count > 1) {
		return result;
	}
	if result.index.is_none() && start != 0 {
		let from_start = find_context_line(lines, context, 0, allow_fuzzy, false);
		if from_start.index.is_some() && from_start.match_count.unwrap_or(0) <= 1 {
			return from_start;
		}
		if from_start.match_count.is_some_and(|count| count > 1) {
			return from_start;
		}
	}
	if !has_signature
		&& space_parts.len() > 1
		&& let Some(hierarchical) = space_hierarchy(lines, &space_parts, start, allow_fuzzy)
	{
		result = hierarchical;
	}
	result
}

fn find_context_relative(
	lines: &[&str],
	pattern: &str,
	context: usize,
	prefer_second: bool,
) -> Option<usize> {
	let pattern = js_trim(pattern);
	let forward = (context + 1..lines.len())
		.filter(|index| js_trim(lines[*index]) == pattern)
		.collect::<Vec<_>>();
	if !forward.is_empty() {
		return Some(if prefer_second && forward.len() > 1 {
			forward[1]
		} else {
			forward[0]
		});
	}
	(0..context)
		.rev()
		.find(|index| js_trim(lines[*index]) == pattern)
}

/// Applies a single context-free JSON patch hunk at the character level.
fn character_match(
	content: &str,
	path: &str,
	hunk: &DiffHunk,
	threshold: f64,
	allow_fuzzy: bool,
) -> Result<(String, Vec<String>), EditError> {
	let old_text = hunk.old_lines.join("\n");
	let new_text = hunk.new_lines.join("\n");
	let mut outcome = find_match(content, &old_text, &FindMatchOptions {
		allow_fuzzy,
		threshold: Some(threshold),
		excluded_ranges: &[],
	});
	if outcome.matched.is_none() && allow_fuzzy {
		let relaxed = threshold.min(0.92);
		if relaxed < threshold {
			let next = find_match(content, &old_text, &FindMatchOptions {
				allow_fuzzy,
				threshold: Some(relaxed),
				excluded_ranges: &[],
			});
			if next.matched.is_some() {
				outcome = next;
			}
		}
	}
	if outcome.occurrences.is_some_and(|count| count > 1) {
		let count = outcome.occurrences.unwrap();
		let previews = outcome
			.occurrence_previews
			.as_deref()
			.unwrap_or_default()
			.join("\n\n");
		let more = if count > 5 {
			format!(" (showing first 5 of {count})")
		} else {
			String::new()
		};
		return Err(EditError::apply(format!(
			"Found {count} occurrences in {path}{more}:\n\n{previews}\n\nAdd more context lines to \
			 disambiguate."
		)));
	}
	if outcome.fuzzy_matches.is_some_and(|count| count > 1) {
		return Err(EditError::apply(format!(
			"Found {} high-confidence matches in {path}. The text must be unique. Please provide \
			 more context to make it unique.",
			outcome.fuzzy_matches.unwrap()
		)));
	}
	let Some(found) = outcome.matched else {
		if let Some(closest) = outcome.closest {
			return Err(EditError::apply(format!(
				"Could not find a close enough match in {path}. Closest match ({:.0}% similar) at \
				 line {}.",
				closest.confidence * 100.0,
				closest.start_line
			)));
		}
		return Err(EditError::apply(format!(
			"Failed to find expected lines in {path}:\n{old_text}"
		)));
	};
	if found.confidence < 1.0 {
		assert_safe_match(
			path,
			&hunk.old_lines,
			found.actual_text.split('\n'),
			&hunk.context_line_indices,
			found.start_line.saturating_sub(1) as usize,
			false,
		)?;
	}
	let adjusted = adjust_indentation(&old_text, &found.actual_text, &new_text);
	let mut warnings = Vec::new();
	if outcome.dominant_fuzzy == Some(true) {
		warnings.push(format!(
			"Dominant fuzzy match selected in {path} near line {} ({:.0}% similar).",
			found.start_line,
			found.confidence * 100.0
		));
	}
	let mut result = String::with_capacity(content.len() + adjusted.len());
	result.push_str(&content[..found.start_index]);
	result.push_str(&adjusted);
	result.push_str(&content[found.start_index + found.actual_text.len()..]);
	Ok((result, warnings))
}

fn assert_safe_match<'a>(
	path: &str,
	pattern: &[String],
	matched: impl Iterator<Item = &'a str>,
	context_line_indices: &[(usize, usize)],
	start: usize,
	complete_lines: bool,
) -> Result<(), EditError> {
	let mut context = context_line_indices.iter().peekable();
	for (offset, (expected, actual)) in pattern.iter().zip(matched).enumerate() {
		if context
			.peek()
			.is_some_and(|&&(old_index, _)| old_index == offset)
		{
			context.next();
			continue;
		}
		if js_trim(expected) == js_trim(actual)
			|| (!complete_lines && strip_comment_prefix(expected) == strip_comment_prefix(actual))
		{
			continue;
		}
		let actual = normalize_for_fuzzy(actual);
		let expected = normalize_for_fuzzy(expected);
		if actual == expected
			|| actual
				.chars()
				.filter(|ch| !ch.is_whitespace())
				.eq(expected.chars().filter(|ch| !ch.is_whitespace()))
		{
			continue;
		}
		if let Some(at) = actual.find(&expected) {
			for discarded in [&actual[..at], &actual[at + expected.len()..]] {
				let discarded = discarded.trim();
				// A brace elsewhere in the replacement does not account for
				// this unmatched brace (or any other non-whitespace affix).
				if !discarded.is_empty() {
					return Err(EditError::apply(format!(
						"Refusing partial-line match in {path} at line {}: the file line also contains \
						 {:?}, which the replacement would silently drop. Provide the complete line in \
						 the hunk.",
						start + offset + 1,
						discarded
					)));
				}
			}
		}
		// Similarity locates candidates; it does not authorize replacing
		// different removed content, even when punctuation happens to agree.
		return Err(EditError::apply(format!(
			"Refusing inexact-line match in {path} at line {}: the file content differs from the old \
			 line. Provide the complete file line in the hunk.",
			start + offset + 1
		)));
	}
	Ok(())
}

fn compute_replacements(
	lines: &[&str],
	path: &str,
	hunks: &[DiffHunk],
	allow_fuzzy: bool,
	complete_lines: bool,
) -> Result<(Vec<Replacement>, Vec<String>), EditError> {
	let mut replacements = Vec::new();
	let mut warnings = Vec::new();
	let mut line_index = 0;
	for hunk in hunks {
		if hunk.old_start_line == Some(0) {
			return Err(EditError::apply(format!(
				"Line hint 0 is out of range for {path} (line numbers start at 1)"
			)));
		}
		if hunk.new_start_line == Some(0) {
			return Err(EditError::apply(format!(
				"Line hint 0 is out of range for {path} (line numbers start at 1)"
			)));
		}
		let line_hint = hunk.old_start_line;
		let aggressive = hunk.change_context.is_some() || line_hint.is_some() || hunk.is_end_of_file;
		// Only consulted after the primary search misses, so built on demand.
		// Envelope context is authoritative; narrowing it can skip unmatched file
		// lines.
		let variants = if complete_lines {
			OnceCell::from(Vec::new())
		} else {
			OnceCell::new()
		};
		let lazy_variants = || variants.get_or_init(|| fallback_variants(hunk, aggressive));
		if let Some(hint) = line_hint
			&& hunk.change_context.is_none()
			&& !hunk.has_context_lines
		{
			line_index = (hint.saturating_sub(1) as usize).min(lines.len().saturating_sub(1));
		}
		let mut context_index = None;
		if let Some(context) = &hunk.change_context {
			let result = find_hierarchical_context(
				lines,
				context,
				line_index,
				line_hint.map(|value| value as usize),
				allow_fuzzy && !complete_lines,
			);
			context_index = result.index;
			if let Some(found) = result.index
				&& result.match_count.is_none_or(|count| count <= 1)
			{
				let first = hunk.old_lines.first().map(|line| js_trim(line));
				let final_context = context.split('\n').next_back().map(js_trim);
				let hierarchical = context.contains('\n') || context.split_whitespace().count() > 2;
				line_index = if first == final_context || hierarchical {
					found
				} else {
					found + 1
				};
			} else {
				let fallback = if complete_lines && result.match_count.is_none_or(|count| count <= 1) {
					None
				} else {
					attempt_sequence_fallback(
						lines,
						hunk,
						line_index,
						line_hint.map(|value| value.saturating_sub(1) as usize),
						allow_fuzzy,
						aggressive,
						&variants,
					)
				};
				if let Some(found) = fallback {
					line_index = found;
				} else if let Some(count) = result.match_count
					&& count > 1
				{
					let display = context.split('\n').next_back().unwrap_or(context);
					let strategy = result
						.strategy
						.map(context_strategy_label)
						.map_or_default(|value| format!(" Matching strategy: {value}."));
					let preview =
						sequence_previews(lines, result.match_indices.as_deref(), result.match_count)
							.map_or_default(|value| format!("\n\n{value}"));
					return Err(EditError::apply(format!(
						"Found {count} matches for context '{display}' in \
						 {path}.{strategy}{preview}\n\nAdd more surrounding context or additional @@ \
						 anchors to make it unique."
					)));
				} else {
					return Err(EditError::apply(format!(
						"Failed to find context '{}' in {path}",
						context.replace('\n', " > ")
					)));
				}
			}
		}

		if hunk.old_lines.is_empty() {
			let insertion = if hunk.change_context.is_some() {
				line_index
			} else if let Some(hint) = hunk.old_start_line.or(hunk.new_start_line) {
				if hint < 1 {
					return Err(EditError::apply(format!(
						"Line hint {hint} is out of range for insertion in {path} (line numbers start \
						 at 1)"
					)));
				}
				if hint as usize > lines.len() + 1 {
					return Err(EditError::apply(format!(
						"Line hint {hint} is out of range for insertion in {path} (file has {} lines)",
						lines.len()
					)));
				}
				hint.saturating_sub(1) as usize
			} else if lines.last() == Some(&"") {
				lines.len() - 1
			} else {
				lines.len()
			};
			replacements.push(Replacement {
				start_index: insertion,
				old_len:     0,
				new_lines:   hunk.new_lines.clone(),
			});
			continue;
		}

		let mut pattern = hunk.old_lines.clone();
		let mut new_lines = hunk.new_lines.clone();
		let mut context_line_indices = hunk.context_line_indices.clone();
		let match_hint = hunk
			.old_start_line
			.map(|value| value.saturating_sub(1) as usize)
			.filter(|value| *value >= line_index);
		let mut result = find_sequence_with_hint(
			lines,
			&pattern.iter().map(String::as_str).collect::<Vec<_>>(),
			line_index,
			match_hint,
			hunk.is_end_of_file,
			allow_fuzzy,
		);
		if result.index.is_none()
			&& pattern.last().is_some_and(String::is_empty)
			&& context_line_indices
				.last()
				.is_some_and(|&(old_index, new_index)| {
					old_index + 1 == pattern.len() && new_index + 1 == new_lines.len()
				}) {
			pattern.pop();
			new_lines.pop();
			context_line_indices.pop();
			result = find_sequence_with_hint(
				lines,
				&pattern.iter().map(String::as_str).collect::<Vec<_>>(),
				line_index,
				match_hint,
				hunk.is_end_of_file,
				allow_fuzzy,
			);
		}
		// Treat copied display numbers as a fallback, never as parser metadata.
		// Literal complete lines must win even if unnumbered lookalikes exist.
		if !matches!(
			result.strategy,
			Some(
				SequenceMatchStrategy::Exact
					| SequenceMatchStrategy::TrimTrailing
					| SequenceMatchStrategy::Trim
					| SequenceMatchStrategy::CommentPrefix
					| SequenceMatchStrategy::Unicode
			)
		) && let Some(variant) = line_number_variant(hunk)
		{
			let candidate = find_sequence_with_hint(
				lines,
				&variant
					.old_lines
					.iter()
					.map(String::as_str)
					.collect::<Vec<_>>(),
				line_index,
				match_hint,
				hunk.is_end_of_file,
				false,
			);
			if candidate.index.is_some() {
				pattern = variant.old_lines;
				new_lines = variant.new_lines;
				context_line_indices = variant.context_line_indices;
				result = candidate;
			}
		}
		if result.index.is_none() || result.match_count.is_some_and(|count| count > 1) {
			for variant in lazy_variants() {
				if variant.old_lines.is_empty() {
					continue;
				}
				let candidate = find_sequence_with_hint(
					lines,
					&variant
						.old_lines
						.iter()
						.map(String::as_str)
						.collect::<Vec<_>>(),
					line_index,
					match_hint,
					hunk.is_end_of_file,
					allow_fuzzy,
				);
				if candidate.index.is_some() && candidate.match_count.unwrap_or(1) <= 1 {
					pattern.clone_from(&variant.old_lines);
					new_lines.clone_from(&variant.new_lines);
					context_line_indices.clone_from(&variant.context_line_indices);
					result = candidate;
					break;
				}
			}
		}
		if result.index.is_none()
			&& let Some(context) = context_index
		{
			for variant in lazy_variants()
				.iter()
				.filter(|variant| variant.old_lines.len() == 1 && variant.new_lines.len() == 1)
			{
				if let Some(found) = find_context_relative(
					lines,
					&variant.old_lines[0],
					context,
					hunk
						.new_lines
						.iter()
						.any(|line| js_trim(line) == js_trim(&variant.old_lines[0])),
				) {
					pattern.clone_from(&variant.old_lines);
					new_lines.clone_from(&variant.new_lines);
					context_line_indices.clone_from(&variant.context_line_indices);
					result.index = Some(found);
					result.confidence = 0.95;
					break;
				}
			}
		}
		if result.index.is_some()
			&& let Some(context) = context_index
			&& pattern.len() == 1
		{
			let duplicate_count = lines
				.iter()
				.filter(|line| js_trim(line) == js_trim(&pattern[0]))
				.count();
			if duplicate_count > 1 {
				let prefer_second = hunk
					.new_lines
					.iter()
					.any(|line| js_trim(line) == js_trim(&pattern[0]));
				if let Some(found) = find_context_relative(lines, &pattern[0], context, prefer_second) {
					result.index = Some(found);
				}
			}
		}
		if result.match_count.is_some_and(|count| count > 1) {
			let hint = match_hint.or_else(|| line_hint.map(|value| value.saturating_sub(1) as usize));
			if let Some(hint) = hint {
				let candidates = result
					.match_indices
					.as_deref()
					.unwrap_or_default()
					.iter()
					.copied()
					.filter(|value| value.abs_diff(hint) <= AMBIGUITY_HINT_WINDOW)
					.collect::<Vec<_>>();
				if candidates.len() == 1 {
					result.index = Some(candidates[0]);
					result.match_count = Some(1);
				}
			}
		}
		let Some(found) = result.index else {
			if result.match_count.is_some_and(|count| count > 1) {
				let count = result.match_count.unwrap();
				let strategy = result
					.strategy
					.map(sequence_strategy_label)
					.map_or_default(|value| format!(" Matching strategy: {value}."));
				let preview =
					sequence_previews(lines, result.match_indices.as_deref(), result.match_count)
						.map_or_default(|value| format!("\n\n{value}"));
				return Err(EditError::apply(format!(
					"Found {count} matches for the text in {path}.{strategy}{preview}\n\nAdd more \
					 surrounding context or additional @@ anchors to make it unique."
				)));
			}
			let refs = pattern.iter().map(String::as_str).collect::<Vec<_>>();
			let (closest, confidence, _) =
				find_closest_sequence_match(lines, &refs, Some(line_index), hunk.is_end_of_file);
			if let Some(closest) = closest.filter(|_| confidence > 0.0) {
				return Err(EditError::apply(format!(
					"Failed to find expected lines in {path}:\n{}\n\nClosest match ({:.0}% similar) \
					 near line {}:\n{}",
					hunk.old_lines.join("\n"),
					confidence * 100.0,
					closest + 1,
					sequence_preview(lines, closest)
				)));
			}
			return Err(EditError::apply(format!(
				"Failed to find expected lines in {path}:\n{}",
				hunk.old_lines.join("\n")
			)));
		};
		if let Some(strategy) = result.strategy {
			if strategy == SequenceMatchStrategy::FuzzyDominant {
				warnings.push(format!(
					"Dominant fuzzy match selected in {path} near line {} ({:.0}% similar).",
					found + 1,
					result.confidence * 100.0
				));
			} else if matches!(
				strategy,
				SequenceMatchStrategy::CommentPrefix
					| SequenceMatchStrategy::Prefix
					| SequenceMatchStrategy::Substring
					| SequenceMatchStrategy::Fuzzy
					| SequenceMatchStrategy::Character
			) {
				warnings.push(format!(
					"Inexact match in {path} near line {}: matched via {} strategy ({:.0}% similar). \
					 Re-read the file if the result is not what you intended.",
					found + 1,
					sequence_strategy_label(strategy),
					result.confidence * 100.0
				));
			}
		}
		if hunk.change_context.is_none()
			&& !hunk.has_context_lines
			&& !hunk.is_end_of_file
			&& line_hint.is_none()
			&& result.match_count.is_some_and(|count| count > 1)
		{
			// Count only candidates from the selected full-hunk matching pass.
			// A fresh suffix search can downgrade an exact match to fuzzy text.
			let count = result.match_count.unwrap();
			let previews =
				sequence_previews(lines, result.match_indices.as_deref(), result.match_count)
					.unwrap_or_default();
			return Err(EditError::apply(format!(
				"Found {count} occurrences in {path}:\n\n{previews}\n\nAdd more context lines to \
				 disambiguate."
			)));
		}
		if context_line_indices.len() == pattern.len()
			&& context_line_indices.len() == new_lines.len()
		{
			line_index = found + pattern.len();
			continue;
		}
		let Some(matched) = lines.get(found..found + pattern.len()) else {
			return Err(EditError::apply(format!(
				"Cannot safely map the matched hunk to complete lines in {path} near line {}.",
				found + 1
			)));
		};
		if matches!(
			result.strategy,
			Some(
				SequenceMatchStrategy::Prefix
					| SequenceMatchStrategy::Substring
					| SequenceMatchStrategy::Fuzzy
					| SequenceMatchStrategy::FuzzyDominant
					| SequenceMatchStrategy::Character
			)
		) || (complete_lines && result.strategy == Some(SequenceMatchStrategy::CommentPrefix))
		{
			assert_safe_match(
				path,
				&pattern,
				matched.iter().copied(),
				&context_line_indices,
				found,
				complete_lines,
			)?;
		}
		replacements.push(Replacement {
			start_index: found,
			old_len:     pattern.len(),
			new_lines:   adjust_lines_indentation(
				&pattern,
				&matched
					.iter()
					.map(|line| (*line).to_owned())
					.collect::<Vec<_>>(),
				&new_lines,
				&context_line_indices,
			),
		});
		line_index = found + pattern.len();
	}
	replacements.sort_by_key(|a| a.start_index);
	for [left, right] in replacements.array_windows() {
		if right.start_index < left.start_index + left.old_len {
			let range = |replacement: &Replacement| {
				if replacement.old_len == 0 {
					format!("{} (insertion)", replacement.start_index + 1)
				} else {
					format!(
						"{}-{}",
						replacement.start_index + 1,
						replacement.start_index + replacement.old_len
					)
				}
			};
			return Err(EditError::apply(format!(
				"Overlapping hunks detected in {path} at lines {} and {}. Split hunks or add more \
				 context to avoid overlap.",
				range(left),
				range(right)
			)));
		}
	}
	Ok((replacements, warnings))
}

/// Codex's line-oriented ladder deliberately excludes the JSON patch mode's
/// comment-prefix, substring, fuzzy, and narrowed-hunk recovery strategies.
fn seek_apply_patch_sequence(
	lines: &[&str],
	pattern: &[impl AsRef<str>],
	start: usize,
	eof: bool,
) -> Option<usize> {
	let end = lines.len().checked_sub(pattern.len())?;
	if start > end {
		return None;
	}
	let comparisons: [fn(&str, &str) -> bool; 4] = [
		|a, b| a == b,
		|a, b| js_trim_end(a) == js_trim_end(b),
		|a, b| js_trim(a) == js_trim(b),
		|a, b| normalize_unicode(a) == normalize_unicode(b),
	];
	let preferred = if eof { end } else { start };
	for from in [preferred, start] {
		for compare in comparisons {
			if let Some(found) = (from..=end).find(|&index| {
				lines[index..index + pattern.len()]
					.iter()
					.zip(pattern)
					.all(|(actual, expected)| compare(actual, expected.as_ref()))
			}) {
				return Some(found);
			}
		}
		if preferred == start {
			break;
		}
	}
	None
}

fn compute_apply_patch_replacements(
	lines: &[&str],
	path: &str,
	hunks: &[DiffHunk],
) -> Result<Vec<Replacement>, EditError> {
	let mut replacements = Vec::with_capacity(hunks.len());
	let mut cursor = 0;
	for hunk in hunks {
		if let Some(hint) = hunk.old_start_line.or(hunk.new_start_line) {
			if hint < 1 || hint as usize > lines.len() + 1 {
				return Err(EditError::apply(format!("Line hint {hint} is out of range for {path}")));
			}
			cursor = cursor.max(hint.saturating_sub(1) as usize);
		}
		if let Some(context) = &hunk.change_context {
			for anchor in context.split('\n') {
				let pattern = [anchor];
				let found =
					seek_apply_patch_sequence(lines, &pattern, cursor, false).ok_or_else(|| {
						EditError::apply(format!("Failed to find context '{anchor}' in {path}"))
					})?;
				cursor = found + 1;
			}
		}
		let found = if hunk.old_lines.is_empty() {
			if hunk.change_context.is_some() || hunk.old_start_line.or(hunk.new_start_line).is_some() {
				cursor
			} else {
				lines.len()
			}
		} else {
			seek_apply_patch_sequence(lines, &hunk.old_lines, cursor, hunk.is_end_of_file).ok_or_else(
				|| {
					EditError::apply(format!(
						"Failed to find expected lines in {path}:\n{}",
						hunk.old_lines.join("\n")
					))
				},
			)?
		};
		let matched = &lines[found..found + hunk.old_lines.len()];
		replacements.push(Replacement {
			start_index: found,
			old_len:     hunk.old_lines.len(),
			new_lines:   adjust_lines_indentation(
				&hunk.old_lines,
				&matched
					.iter()
					.map(|line| (*line).to_owned())
					.collect::<Vec<_>>(),
				&hunk.new_lines,
				&hunk.context_line_indices,
			),
		});
		cursor = found + hunk.old_lines.len();
	}
	Ok(replacements)
}

fn apply_hunks(
	content: &str,
	path: &str,
	hunks: &[DiffHunk],
	threshold: f64,
	allow_fuzzy: bool,
	first_match: bool,
	complete_lines: bool,
) -> Result<(String, Vec<String>), EditError> {
	let had_newline = content.ends_with('\n');
	if !first_match && !complete_lines && hunks.len() == 1 {
		let hunk = &hunks[0];
		if hunk.change_context.is_none()
			&& !hunk.has_context_lines
			&& !hunk.old_lines.is_empty()
			&& hunk.old_start_line.is_none()
			&& !hunk.is_end_of_file
			&& !has_line_number_prefixes(hunk)
		{
			let (mut next, warnings) = character_match(content, path, hunk, threshold, allow_fuzzy)?;
			if had_newline && !next.ends_with('\n') {
				next.push('\n');
			} else if !had_newline {
				next.truncate(next.trim_end_matches('\n').len());
			}
			return Ok((next, warnings));
		}
	}
	let mut lines = content.split('\n').collect::<Vec<_>>();
	if first_match && content.is_empty() {
		lines.clear();
	}
	let stripped = had_newline && lines.pop_if(|line| line.is_empty()).is_some();
	let (replacements, warnings) = if first_match {
		(compute_apply_patch_replacements(&lines, path, hunks)?, Vec::new())
	} else {
		compute_replacements(&lines, path, hunks, allow_fuzzy, complete_lines)?
	};
	// Replacements are sorted and disjoint: copy forward over borrowed lines.
	let mut result: Vec<&str> = Vec::with_capacity(lines.len() + 1);
	let mut copied = 0;
	for replacement in &replacements {
		result.extend_from_slice(&lines[copied..replacement.start_index]);
		result.extend(replacement.new_lines.iter().map(String::as_str));
		copied = replacement.start_index + replacement.old_len;
	}
	result.extend_from_slice(&lines[copied..]);
	if (first_match || complete_lines) && result.is_empty() {
		return Ok((String::new(), warnings));
	}
	if stripped {
		result.push("");
	}
	let mut next = result.join("\n");
	if had_newline && !next.ends_with('\n') {
		next.push('\n');
	} else if !had_newline {
		next.truncate(next.trim_end_matches('\n').len());
	}
	Ok((next, warnings))
}

fn validate_rename(
	input: &PatchInput<'_>,
	source: &Resolved,
	files: &mut dyn FileSource,
) -> Result<Option<Resolved>, EditError> {
	let Some(rename) = input.rename else {
		return Ok(None);
	};
	let destination = files.resolve(rename, false)?;
	if destination.location == source.location {
		return Err(EditError::apply("rename path is the same as source path"));
	}
	if files.exists(&destination.location) {
		return Err(EditError::apply(format!(
			"Cannot rename {} to {rename}: destination already exists.",
			input.path
		)));
	}
	Ok(Some(destination))
}

const fn engine_op(op: Operation) -> FileOp {
	match op {
		Operation::Create => FileOp::Create,
		Operation::Delete => FileOp::Delete,
		Operation::Update => FileOp::Update,
	}
}

fn stage_from_parts(
	input: &PatchInput<'_>,
	resolved: Resolved,
	read: Option<Arc<FileRead>>,
	after: Option<String>,
	warnings: Vec<String>,
	move_to: Option<Resolved>,
	use_new_encoding: bool,
) -> Result<StagedFile, EditError> {
	let before = read.as_ref().map_or_default(|value| value.text.clone());
	let comparison_after = after.as_deref().unwrap_or("");
	let source_path = move_to
		.as_ref()
		.map_or(input.path, |value| value.display.as_str());
	// Both renderings come from one Myers run over the same line tokens.
	let source =
		BlockContextSource { path: Some(source_path), lang: None, streaming: false };
	let line_diff = LineDiff::new(&before, comparison_after);
	let unified = line_diff.unified(None, &source);
	let preview = line_diff.numbered(None, &source);
	let op = engine_op(input.op);
	let persisted = match after.as_deref() {
		Some(text) if use_new_encoding || read.is_none() => Some(persist_new(&resolved, text)?),
		Some(text) if move_to.is_some() && read.as_ref().is_some_and(|value| value.text == text) => {
			// A content-preserving move must not reserialize notebook JSON or
			// reconstruct the source's BOM and individual line terminators.
			Some(read.as_ref().unwrap().raw.clone())
		},
		Some(text) => Some(read.as_ref().unwrap().persist(text)?),
		None => None,
	};
	let mut staged = StagedFile::new(resolved.display.clone(), resolved.location, op);
	staged.move_to = move_to;
	staged.existed = read.is_some();
	staged.before_raw = read.as_ref().map(|value| value.raw.clone());
	staged.before = before;
	staged.after = after.unwrap_or_else(|| staged.before.clone());
	staged.persisted = persisted;
	staged.diff = unified.diff;
	staged.preview_diff = Some(preview.diff);
	staged.first_changed_line = unified.first_changed_line;
	staged.header = HeaderKind::Path;
	staged.warnings = warnings;
	Ok(staged)
}

/// One patch entry resolved and applied in memory, before it is staged or
/// previewed.
struct AppliedEntry {
	resolved:         Resolved,
	read:             Option<Arc<FileRead>>,
	after:            Option<String>,
	warnings:         Vec<String>,
	move_to:          Option<Resolved>,
	use_new_encoding: bool,
	/// The target exists but could not be decoded; a delete needs no text.
	undecodable:      bool,
}

fn apply_entry(
	input: &PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
	complete_lines: bool,
) -> Result<AppliedEntry, EditError> {
	let must_exist = input.op != Operation::Create;
	let resolved = files.resolve(input.path, must_exist)?;
	let move_to = validate_rename(input, &resolved, files)?;
	match input.op {
		Operation::Create => {
			let diff = input
				.diff
				.ok_or_else(|| EditError::apply("Create operation requires diff (file content)"))?;
			// Existence must not decode, but the generated-file guard must
			// still run: an undecodable file still exists, and a generated
			// one still rejects on overwrite. try_read runs the guard before
			// decoding, so only the undecodable-target error means it passed.
			match files.try_read(&resolved) {
				Ok(read) => {
					if read.is_some() && !allow_create_overwrite {
						return Err(EditError::apply(format!(
							"Cannot create {}: file already exists. Use *** Update File to modify it in \
							 place.",
							input.path
						)));
					}
				},
				Err(err) if err.is_invalid_utf8() => {
					if !allow_create_overwrite {
						return Err(EditError::apply(format!(
							"Cannot create {}: file already exists. Use *** Update File to modify it in \
							 place.",
							input.path
						)));
					}
				},
				Err(err) => return Err(err),
			}
			let normalized = normalize_create_content(diff);
			let content = if normalized.ends_with('\n') {
				normalized
			} else {
				format!("{normalized}\n")
			};
			Ok(AppliedEntry {
				resolved,
				read: None,
				after: Some(content),
				warnings: Vec::new(),
				move_to: None,
				use_new_encoding: true,
				undecodable: false,
			})
		},
		Operation::Delete => {
			match files.try_read(&resolved) {
				Ok(Some(read)) => Ok(AppliedEntry {
					resolved:         read.resolved.clone(),
					read:             Some(read),
					after:            None,
					warnings:         Vec::new(),
					move_to:          None,
					use_new_encoding: false,
					undecodable:      false,
				}),
				Ok(None) => Err(EditError::rejected(
					Rejection::FileNotFound,
					format!("File not found: {}", resolved.display),
				)),
				// Deleting needs existence, not text: the failed read already
				// proved the file exists.
				Err(err) if err.is_invalid_utf8() => Ok(AppliedEntry {
					resolved,
					read: None,
					after: None,
					warnings: Vec::new(),
					move_to: None,
					use_new_encoding: false,
					undecodable: true,
				}),
				Err(err) => Err(err),
			}
		},
		Operation::Update => {
			let diff = input
				.diff
				.or_else(|| input.rename.map(|_| ""))
				.ok_or_else(|| EditError::apply("Update operation requires diff (hunks)"))?;
			let read = files.read(input.path)?;
			let (after, warnings) = if move_to.is_some() && js_trim(diff).is_empty() {
				(read.text.clone(), Vec::new())
			} else {
				let hunks = parse_diff_hunks(diff)?;
				if hunks.is_empty() {
					return Err(EditError::apply("Diff contains no hunks"));
				}
				apply_hunks(
					&read.text,
					input.path,
					&hunks,
					threshold,
					allow_fuzzy,
					input.first_match,
					complete_lines,
				)?
			};
			Ok(AppliedEntry {
				resolved: read.resolved.clone(),
				read: Some(read),
				after: Some(after),
				warnings,
				move_to,
				use_new_encoding: false,
				undecodable: false,
			})
		},
	}
}

/// Stage one patch entry without writing to disk.
pub fn stage_patch(
	input: PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
) -> Result<StagedFile, EditError> {
	stage_patch_with_policy(input, files, allow_fuzzy, threshold, allow_create_overwrite, false)
}

/// Envelope hunks replace complete lines, while JSON patch retains its
/// character-level replacement of an exact substring.
pub(crate) fn stage_apply_patch(
	input: PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
) -> Result<StagedFile, EditError> {
	stage_patch_with_policy(input, files, allow_fuzzy, threshold, false, true)
}

fn stage_patch_with_policy(
	input: PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
	complete_lines: bool,
) -> Result<StagedFile, EditError> {
	let entry =
		apply_entry(&input, files, allow_fuzzy, threshold, allow_create_overwrite, complete_lines)?;
	let mut staged = stage_from_parts(
		&input,
		entry.resolved,
		entry.read,
		entry.after,
		entry.warnings,
		entry.move_to,
		entry.use_new_encoding,
	)?;
	staged.existed |= entry.undecodable;
	Ok(staged)
}

/// Preview one patch entry, returning its error as model-facing text.
/// `streaming` skips block context while arguments are still arriving.
pub fn preview_patch(
	input: PatchInput<'_>,
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
	allow_create_overwrite: bool,
	streaming: bool,
) -> PreviewFile {
	let display = input.path.to_owned();
	let rename = input.rename.map(str::to_owned);
	match apply_entry(&input, files, allow_fuzzy, threshold, allow_create_overwrite, false)
		.and_then(|entry| preview_entry(&input, entry, streaming))
	{
		Ok(preview) => preview,
		Err(error) => {
			PreviewFile { display, error: Some(error.to_string()), rename, ..PreviewFile::default() }
		},
	}
}

/// The part of [`stage_from_parts`] a preview shows: the numbered diff, plus
/// the persist step only where it can fail (notebook re-serialization).
fn preview_entry(
	input: &PatchInput<'_>,
	entry: AppliedEntry,
	streaming: bool,
) -> Result<PreviewFile, EditError> {
	if let Some(text) = entry.after.as_deref() {
		match &entry.read {
			Some(read) if !entry.use_new_encoding => {
				if read.is_notebook {
					read.persist(text)?;
				}
			},
			_ => {
				if entry.resolved.location.is_notebook() {
					persist_new(&entry.resolved, text)?;
				}
			},
		}
	}
	let before = entry.read.as_ref().map_or("", |read| read.text.as_str());
	let source_path = entry
		.move_to
		.as_ref()
		.map_or(input.path, |value| value.display.as_str());
	let diff = generate_diff_string(
		before,
		entry.after.as_deref().unwrap_or(""),
		None,
		&BlockContextSource { path: Some(source_path), lang: None, streaming },
	);
	Ok(PreviewFile {
		display:            entry.resolved.display,
		diff:               Some(diff.diff),
		first_changed_line: diff.first_changed_line,
		error:              None,
		op:                 Some(engine_op(input.op)),
		rename:             entry.move_to.map(|value| value.display),
	})
}

fn entry_input<'a>(
	path: &'a str,
	entry: &'a EditEntry,
	first_match: bool,
) -> Result<PatchInput<'a>, EditError> {
	Ok(PatchInput {
		path,
		op: Operation::parse(entry.op.as_deref())?,
		rename: entry.rename.as_deref(),
		diff: entry.diff.as_deref(),
		first_match,
	})
}

impl ModeEngine for PatchEngine {
	fn mode(&self) -> EditMode {
		EditMode::Patch
	}

	fn preview(
		&self,
		args: &ArgSnapshot,
		streaming: bool,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Vec<PreviewFile> {
		let Some(path) = args.path.as_deref() else {
			return Vec::new();
		};
		let Some(entry) = args.edits.iter().find(|entry| !streaming || entry.closed) else {
			return Vec::new();
		};
		match entry_input(path, entry, self.first_match) {
			Ok(input) => {
				vec![preview_patch(
					input,
					files,
					self.allow_fuzzy,
					self.fuzzy_threshold,
					true,
					streaming,
				)]
			},
			Err(error) => vec![PreviewFile {
				display: path.to_owned(),
				error: Some(error.to_string()),
				..PreviewFile::default()
			}],
		}
	}

	fn stage(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Result<Vec<StagedFile>, EditError> {
		self.stage_with_policy(args, files, false)
	}

	fn inspect(&self, args: &ArgSnapshot) -> Inspection {
		Self::inspect_payload(args)
	}
}

impl PatchEngine {
	pub(crate) fn stage_complete_lines(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
	) -> Result<Vec<StagedFile>, EditError> {
		self.stage_with_policy(args, files, true)
	}

	fn stage_with_policy(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		complete_lines: bool,
	) -> Result<Vec<StagedFile>, EditError> {
		let path = args
			.path
			.as_deref()
			.ok_or_else(|| EditError::parse("Patch path is required"))?;
		let entries = args
			.edits
			.iter()
			.filter(|entry| entry.closed || args.complete)
			.collect::<Vec<_>>();
		if entries.is_empty() {
			return Err(EditError::apply("No files were modified."));
		}
		if entries.len() == 1 {
			return Ok(vec![stage_patch_with_policy(
				entry_input(path, entries[0], self.first_match)?,
				files,
				self.allow_fuzzy,
				self.fuzzy_threshold,
				true,
				complete_lines,
			)?]);
		}

		let first = entry_input(path, entries[0], self.first_match)?;
		let initial_resolved = files.resolve(path, first.op != Operation::Create)?;
		// After a create or delete, later updates use replacement text or fail
		// the existence check; only an initial update needs the original text.
		let needs_content = first.op == Operation::Update;
		let (initial, initially_existed) = match files.try_read(&initial_resolved) {
			Ok(initial) => {
				let existed = initial.is_some();
				(initial, existed)
			},
			Err(err) if err.is_invalid_utf8() && !needs_content => (None, true),
			Err(err) => return Err(err),
		};
		let initial_before = initial.as_ref().map_or_default(|read| read.text.clone());
		let mut current = initial_before;
		let mut exists = initially_existed;
		let mut final_op = FileOp::Update;
		let mut warnings = Vec::new();
		let mut move_to = None;
		let mut use_new_encoding = false;
		for entry in entries {
			let input = entry_input(path, entry, self.first_match)?;
			if let Some(rename) = input.rename {
				let destination = files.resolve(rename, false)?;
				if destination.location == initial_resolved.location {
					return Err(EditError::apply("rename path is the same as source path"));
				}
				if files.exists(&destination.location) {
					return Err(EditError::apply(format!(
						"Cannot rename {path} to {rename}: destination already exists."
					)));
				}
				if input.op == Operation::Update {
					move_to = Some(destination);
				}
			}
			match input.op {
				Operation::Create => {
					let diff = input.diff.ok_or_else(|| {
						EditError::apply("Create operation requires diff (file content)")
					})?;
					let normalized = normalize_create_content(diff);
					current = if normalized.ends_with('\n') {
						normalized
					} else {
						format!("{normalized}\n")
					};
					exists = true;
					final_op = FileOp::Create;
					use_new_encoding = true;
				},
				Operation::Delete => {
					if !exists {
						return Err(EditError::rejected(
							Rejection::FileNotFound,
							format!("File not found: {path}"),
						));
					}
					exists = false;
					final_op = FileOp::Delete;
				},
				Operation::Update => {
					if !exists {
						return Err(EditError::rejected(
							Rejection::FileNotFound,
							format!("File not found: {path}"),
						));
					}
					let diff = input
						.diff
						.or_else(|| input.rename.map(|_| ""))
						.ok_or_else(|| EditError::apply("Update operation requires diff (hunks)"))?;
					if !(input.rename.is_some() && js_trim(diff).is_empty()) {
						let hunks = parse_diff_hunks(diff)?;
						if hunks.is_empty() {
							return Err(EditError::apply("Diff contains no hunks"));
						}
						let (next, mut next_warnings) = apply_hunks(
							&current,
							path,
							&hunks,
							self.fuzzy_threshold,
							self.allow_fuzzy,
							self.first_match,
							complete_lines,
						)?;
						current = next;
						warnings.append(&mut next_warnings);
					}
					final_op = FileOp::Update;
				},
			}
		}
		let synthetic = PatchInput {
			path,
			op: match final_op {
				FileOp::Create => Operation::Create,
				FileOp::Delete => Operation::Delete,
				_ => Operation::Update,
			},
			rename: None,
			diff: None,
			first_match: self.first_match,
		};
		let after = exists.then_some(current);
		Ok(vec![{
			let mut staged = stage_from_parts(
				&synthetic,
				initial_resolved,
				initial,
				after,
				warnings,
				move_to,
				use_new_encoding,
			)?;
			if !needs_content && initially_existed {
				// Existence-only sequence on an unreadable file stages without
				// content, but the target did exist.
				staged.existed = true;
			}
			staged
		}])
	}

	fn inspect_payload(args: &ArgSnapshot) -> Inspection {
		let Some(path) = args.path.as_ref().filter(|path| !path.is_empty()) else {
			return Inspection::default();
		};
		let mut digest = None::<String>;
		let mut file_ops = Vec::new();
		for entry in &args.edits {
			if let Some(diff) = &entry.diff {
				// Create content may be raw or uniformly `+`-prefixed. Use the
				// same normalization as staging; it has no file-header rows.
				let normalized = normalize_to_lf(diff);
				let diff = normalized.as_ref();
				let added = if entry.op.as_deref() == Some("create") {
					normalize_create_content(diff)
				} else {
					super::added_lines(diff.split('\n'), true).unwrap_or_default()
				};
				match &mut digest {
					Some(current) => {
						current.push('\n');
						current.push_str(&added);
					},
					None => digest = Some(added),
				}
			}
			match entry.op.as_deref() {
				Some("create") => file_ops.push(FileOpIntent::Create { path: path.clone() }),
				Some("delete") => file_ops.push(FileOpIntent::Delete { path: path.clone() }),
				_ => {},
			}
			if let Some(rename) = &entry.rename
				&& entry.op.as_deref().is_none_or(|op| op == "update")
			{
				file_ops.push(FileOpIntent::Move { from: path.clone(), to: rename.clone() });
			}
		}
		Inspection {
			paths: vec![path.clone()],
			entries: digest.map_or_default(|value| vec![(path.clone(), value)]),
			file_ops,
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn inspect_digest_strips_create_prefixes() {
		let inspect = |diff: &str| {
			let args = ArgSnapshot {
				path: Some("a.txt".into()),
				edits: vec![EditEntry {
					op: Some("create".into()),
					diff: Some(diff.into()),
					..EditEntry::default()
				}],
				..ArgSnapshot::default()
			};
			PatchEngine { allow_fuzzy: false, fuzzy_threshold: 0.95, first_match: false }
				.inspect(&args)
				.entries
		};
		assert_eq!(inspect("+one\n+two"), vec![("a.txt".to_owned(), "one\ntwo".to_owned())]);
		assert_eq!(inspect("one\ntwo"), vec![("a.txt".to_owned(), "one\ntwo".to_owned())]);
		assert_eq!(inspect("@@\n+++ literal"), vec![(
			"a.txt".to_owned(),
			"@@\n+++ literal".to_owned()
		)]);
		assert_eq!(inspect("+++ literal"), vec![("a.txt".to_owned(), "++ literal".to_owned())]);
	}

	#[test]
	fn inspect_digest_retains_metadata_shaped_additions_inside_hunks() {
		let args = ArgSnapshot {
			path: Some("a.txt".into()),
			edits: vec![EditEntry {
				diff: Some("--- a/a.txt\n+++ b/a.txt\n@@\n--- old\n+++ new".into()),
				..EditEntry::default()
			}],
			..ArgSnapshot::default()
		};
		let inspected =
			PatchEngine { allow_fuzzy: false, fuzzy_threshold: 0.95, first_match: false }
				.inspect(&args);
		assert_eq!(inspected.entries, vec![("a.txt".to_owned(), "++ new".to_owned())]);
	}

	#[test]
	fn trailing_newline_policy_is_preserved() {
		let hunk = DiffHunk {
			change_context:       None,
			old_start_line:       None,
			new_start_line:       None,
			has_context_lines:    false,
			old_lines:            vec!["one".into()],
			new_lines:            vec!["two".into()],
			context_line_indices: Vec::new(),
			is_end_of_file:       false,
		};
		assert_eq!(
			apply_hunks("one\n", "a.txt", std::slice::from_ref(&hunk), 0.95, true, false, false)
				.unwrap()
				.0,
			"two\n"
		);
		assert_eq!(
			apply_hunks("one", "a.txt", &[hunk], 0.95, true, false, false)
				.unwrap()
				.0,
			"two"
		);
	}
}
