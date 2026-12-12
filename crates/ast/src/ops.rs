//! Language resolution, pattern compilation, and edit application shared by
//! the structural search engine ([`crate::search`]) and grammar checks.

use std::{collections::HashMap, path::Path};

use anyhow::{Result, anyhow};
use ast_grep_core::{
	AstGrep, MatchStrictness,
	matcher::{Pattern, PatternError},
	source::Edit,
	tree_sitter::{LanguageExt, StrDoc},
};

use crate::language::SupportLang;

/// Every language alias, sorted and comma-separated.
#[must_use]
pub fn supported_lang_list() -> String {
	SupportLang::sorted_aliases().join(", ")
}

/// The language an alias names.
///
/// # Errors
/// The alias is unknown; the message lists the supported ones.
pub fn resolve_supported_lang(value: &str) -> Result<SupportLang> {
	SupportLang::from_alias(value).ok_or_else(|| {
		anyhow!("Unsupported language '{value}'. Supported: {}", supported_lang_list())
	})
}

/// The explicit `lang` alias when given, else the language of `file_path`'s
/// name.
///
/// # Errors
/// The alias is unknown, or the file name maps to no language.
pub fn resolve_language(lang: Option<&str>, file_path: &Path) -> Result<SupportLang> {
	if let Some(lang) = lang.map(str::trim).filter(|lang| !lang.is_empty()) {
		return resolve_supported_lang(lang);
	}
	SupportLang::from_path(file_path).ok_or_else(|| {
		anyhow!(
			"Unable to infer language from file extension: {}. Specify `lang` explicitly.",
			file_path.display()
		)
	})
}

/// `pattern` compiled for `lang` with `strictness`, parsed as a `selector`
/// node when given. A multi-node fragment is retried inside a wrapper where
/// the language has one.
///
/// # Errors
/// The pattern does not parse (`Invalid pattern: …`).
pub fn compile_pattern(
	pattern: &str,
	selector: Option<&str>,
	strictness: &MatchStrictness,
	lang: SupportLang,
) -> Result<Pattern> {
	let selector = selector.map(str::trim).filter(|s| !s.is_empty());
	let mut compiled = if selector.is_none()
		&& lang == SupportLang::CSharp
		&& let Some(contextual) = compile_csharp_contextual_pattern(pattern, strictness)
	{
		contextual
	} else if let Some(selector) = selector {
		Pattern::contextual(pattern, selector, lang)
			.map_err(|err| anyhow!("Invalid pattern: {err}"))?
	} else {
		match Pattern::try_new(pattern, lang) {
			Ok(compiled) => compiled,
			// A fragment like `"key": $V` parses to multiple root nodes and is
			// rejected as `MultipleNode`; auto-wrap it in a single-node context
			// before giving up. Any other error, or a failed fallback, keeps the
			// original message so genuinely-bad patterns behave as before.
			Err(err @ PatternError::MultipleNode(_)) => {
				match compile_wrapped_fallback(pattern, strictness, lang) {
					Some(compiled) => return Ok(compiled),
					None => return Err(anyhow!("Invalid pattern: {err}")),
				}
			},
			Err(err) => return Err(anyhow!("Invalid pattern: {err}")),
		}
	};
	compiled.strictness = strictness.clone();
	Ok(compiled)
}

/// Compile a rewrite pattern without losing C# assignment captures.
///
/// A contextual assignment is used only when it recovers more metavariables;
/// explicit selectors and every other language keep their normal pattern.
pub fn compile_rewrite_pattern(
	pattern: &str,
	selector: Option<&str>,
	strictness: &MatchStrictness,
	lang: SupportLang,
) -> Result<Pattern> {
	let compiled = compile_pattern(pattern, selector, strictness, lang)?;
	if selector.is_some() || lang != SupportLang::CSharp {
		return Ok(compiled);
	}
	let wrapped = format!("{{ {pattern}; }}");
	match Pattern::contextual(&wrapped, "assignment_expression", lang) {
		Ok(mut contextual) if contextual.defined_vars().len() > compiled.defined_vars().len() => {
			contextual.strictness = strictness.clone();
			Ok(contextual)
		},
		_ => Ok(compiled),
	}
}

/// C# does not accept a bare identifier or member declaration at
/// compilation-unit scope. tree-sitter still produces an error node, so
/// ast-grep considers the pattern compiled but it can never match the
/// identifier/method node in a valid source file. Parse those two advertised
/// fragment forms inside the smallest valid C# context.
fn compile_csharp_contextual_pattern(
	pattern: &str,
	strictness: &MatchStrictness,
) -> Option<Pattern> {
	let trimmed = pattern.trim();
	let (context, selector) = if is_csharp_identifier(trimmed) {
		(format!("{trimmed}();"), "identifier")
	} else if looks_like_csharp_method_declaration(trimmed) {
		(format!("class __OmpPatternClass {{ {trimmed} }}"), "method_declaration")
	} else {
		return None;
	};
	let mut compiled = Pattern::contextual(&context, selector, SupportLang::CSharp).ok()?;
	compiled.strictness = strictness.clone();
	Some(compiled)
}

fn is_csharp_identifier(value: &str) -> bool {
	let identifier = value.strip_prefix('@').unwrap_or(value);
	let mut chars = identifier.chars();
	chars
		.next()
		.is_some_and(|ch| ch == '_' || ch.is_alphabetic())
		&& chars.all(|ch| ch == '_' || ch.is_alphanumeric())
}

fn looks_like_csharp_method_declaration(pattern: &str) -> bool {
	let Some((prefix, _)) = pattern.split_once('(') else {
		return false;
	};
	let prefix = prefix.trim();
	(prefix.split_whitespace().count() >= 2)
		&& !prefix.contains(['=', '.'])
		&& (pattern.contains('{') || pattern.trim_end().ends_with(';') || pattern.contains("=>"))
}

/// Language-specific wrapper template used to turn a multi-node fragment into a
/// single selectable node. `None` for languages without a template — those keep
/// the original `MultipleNode` error.
const fn wrapper_template(lang: SupportLang) -> Option<(&'static str, &'static str, &'static str)> {
	// (prefix, suffix, selector-kind); the fragment is spliced between
	// prefix/suffix.
	match lang {
		SupportLang::Json => Some(("{", "}", "pair")),
		_ => None,
	}
}

/// Retry a fragment that failed as `MultipleNode` by wrapping it in a minimal
/// valid context and selecting the node kind that spans it. Returns the
/// compiled pattern (with `strictness` applied) or `None` if this language has
/// no template or the wrapped form still fails to compile.
fn compile_wrapped_fallback(
	pattern: &str,
	strictness: &MatchStrictness,
	lang: SupportLang,
) -> Option<Pattern> {
	let (prefix, suffix, selector) = wrapper_template(lang)?;
	// JSON only accepts a bare `$V` inside a string, so quote value-position
	// metavars; ast-grep still reads the quoted `"$V"` as capture `V`.
	let prepared = if lang == SupportLang::Json {
		quote_bare_metavars(pattern)
	} else {
		pattern.to_string()
	};
	let context = format!("{prefix} {prepared} {suffix}");
	let mut compiled = Pattern::contextual(&context, selector, lang).ok()?;
	compiled.strictness = strictness.clone();
	Some(compiled)
}

/// Wrap bare `$NAME` / `$$$NAME` metavars in double quotes so a JSON wrapper
/// parses. Metavars already inside a string literal (including `"$V"`) are left
/// untouched; a quote toggles in/out of string context.
fn quote_bare_metavars(pattern: &str) -> String {
	let bytes = pattern.as_bytes();
	let mut out = String::with_capacity(pattern.len() + 4);
	let mut in_string = false;
	let mut index = 0;
	while index < bytes.len() {
		let byte = bytes[index];
		if byte == b'"' && (index == 0 || bytes[index - 1] != b'\\') {
			in_string = !in_string;
			out.push('"');
			index += 1;
			continue;
		}
		if byte == b'$' && !in_string {
			// Consume `$`, an optional `$$` ellipsis, then the identifier.
			let start = index;
			index += 1;
			if bytes[index..].starts_with(b"$$") {
				index += 2;
			}
			while index < bytes.len() && (bytes[index].is_ascii_alphanumeric() || bytes[index] == b'_')
			{
				index += 1;
			}
			out.push('"');
			out.push_str(&pattern[start..index]);
			out.push('"');
			continue;
		}
		// Copy this byte's full UTF-8 char so multi-byte content is preserved.
		let char_end = next_char_boundary(bytes, index);
		out.push_str(&pattern[index..char_end]);
		index = char_end;
	}
	out
}

/// Byte index of the end of the UTF-8 character starting at `index`.
const fn next_char_boundary(bytes: &[u8], index: usize) -> usize {
	let mut end = index + 1;
	while end < bytes.len() && (bytes[end] & 0b1100_0000) == 0b1000_0000 {
		end += 1;
	}
	end
}

/// `content` with `edits` applied; byte-identical edits count once.
///
/// # Errors
/// Edits overlap, fall outside `content`, or insert invalid UTF-8.
pub fn apply_edits<'e>(
	content: &str,
	edits: impl IntoIterator<Item = &'e Edit<String>>,
) -> Result<String> {
	let mut sorted: Vec<&Edit<String>> = edits.into_iter().collect();
	sorted.sort_by(|a, b| {
		a.position
			.cmp(&b.position)
			.then(a.deleted_length.cmp(&b.deleted_length))
			.then(a.inserted_text.cmp(&b.inserted_text))
	});
	// Byte-identical edits (same span, same replacement) are one deterministic
	// edit: multiple patterns matching the same node collapse instead of
	// tripping the overlap check. Only divergent overlaps are ambiguous.
	sorted.dedup_by(|a, b| {
		a.position == b.position
			&& a.deleted_length == b.deleted_length
			&& a.inserted_text == b.inserted_text
	});
	let mut prev_end = 0usize;
	let mut capacity = content.len();
	for edit in &sorted {
		if edit.position < prev_end {
			return Err(anyhow!(
				"Overlapping replacements detected; refine pattern to avoid ambiguous edits"
			));
		}
		prev_end = edit.position.saturating_add(edit.deleted_length);
		capacity = (capacity + edit.inserted_text.len()).saturating_sub(edit.deleted_length);
	}

	// Edits are sorted and disjoint: copy the gaps and replacements forward
	// once instead of shifting the tail of the string for every edit.
	let mut output = String::with_capacity(capacity);
	let mut copied = 0;
	for edit in sorted {
		let start = edit.position;
		let end = edit.position.saturating_add(edit.deleted_length);
		if end > content.len() || !content.is_char_boundary(start) || !content.is_char_boundary(end) {
			return Err(anyhow!("Computed edit range is out of bounds"));
		}
		let replacement = std::str::from_utf8(&edit.inserted_text)
			.map_err(|err| anyhow!("Replacement text is not valid UTF-8: {err}"))?;
		output.push_str(&content[copied..start]);
		output.push_str(replacement);
		copied = end;
	}
	output.push_str(&content[copied..]);
	Ok(output)
}

/// Validate staged, unique edits against the original syntax tree.
///
/// Existing recovery nodes may survive outside the edited spans, but no new or
/// widened ERROR/MISSING node may appear in the rewritten source.
pub fn validate_rewrite<'e>(
	ast: &AstGrep<StrDoc<SupportLang>>,
	rewritten: &str,
	edits: impl Iterator<Item = &'e Edit<String>> + Clone,
) -> Result<()> {
	let mut existing = HashMap::new();
	for node in ast
		.root()
		.dfs()
		.filter(|node| node.is_error() || node.is_missing())
	{
		let range = node.range();
		let mut shift = 0_isize;
		for edit in edits.clone() {
			let end = edit.position.saturating_add(edit.deleted_length);
			let touches = if range.is_empty() || edit.deleted_length == 0 {
				edit.position <= range.end && end >= range.start
			} else {
				edit.position < range.end && end > range.start
			};
			if touches {
				let position = node.start_pos();
				return Err(anyhow!(
					"rewrite touches a pre-existing parse error at {}:{} ({})",
					position.line() + 1,
					position.column(&node) + 1,
					node.kind()
				));
			}
			if end <= range.start {
				shift += edit.inserted_text.len() as isize - edit.deleted_length as isize;
			}
		}
		let start = range
			.start
			.checked_add_signed(shift)
			.ok_or_else(|| anyhow!("Computed parse-error range is out of bounds"))?;
		let end = range
			.end
			.checked_add_signed(shift)
			.ok_or_else(|| anyhow!("Computed parse-error range is out of bounds"))?;
		*existing
			.entry((start, end, node.kind_id(), node.is_missing()))
			.or_insert(0_usize) += 1;
	}

	let rewritten_ast = (*ast.root().lang()).ast_grep(rewritten);
	for node in rewritten_ast
		.root()
		.dfs()
		.filter(|node| node.is_error() || node.is_missing())
	{
		let range = node.range();
		let count = existing.get_mut(&(range.start, range.end, node.kind_id(), node.is_missing()));
		if let Some(count) = count.filter(|count| **count > 0) {
			*count -= 1;
			continue;
		}
		let position = node.start_pos();
		return Err(anyhow!(
			"rewrite introduces a parse error at {}:{} ({})",
			position.line() + 1,
			position.column(&node) + 1,
			node.kind()
		));
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use std::collections::HashMap;

	use ast_grep_core::{MatchStrictness, source::Edit, tree_sitter::LanguageExt};
	use tokio_util::sync::CancellationToken;

	use super::{
		SupportLang, apply_edits, compile_pattern, compile_rewrite_pattern, resolve_supported_lang,
		validate_rewrite,
	};
	use crate::search::{self, Mode, Rewrite};

	const TYPED_JEST: &str = r#"const ActualHomeService = jest.requireActual<typeof import("../../services/home-service")>(
  "../../services/home-service",
).default;
expect(root.settingsStore.setRetryFunc).not.toHaveBeenCalled();
mockRespondArrival.mockResolvedValueOnce(undefined);
"#;

	#[test]
	fn rewrite_validation_preserves_the_reported_typed_jest_recovery_node() {
		let ast = SupportLang::TypeScript.ast_grep(TYPED_JEST);
		assert!(
			ast.root()
				.dfs()
				.any(|node| node.is_error() && node.text() == ",")
		);
		let old = "root.settingsStore.setRetryFunc";
		let edit = Edit {
			position:       TYPED_JEST.find(old).unwrap(),
			deleted_length: old.len(),
			inserted_text:  b"root.settingsStore.requestReadRetry".to_vec(),
		};
		let output = apply_edits(TYPED_JEST, [&edit]).expect("replacement bytes should apply");
		validate_rewrite(&ast, &output, [&edit].into_iter())
			.expect("an unchanged unrelated grammar error must not block a healthy expression");
		assert!(
			output.contains("expect(root.settingsStore.requestReadRetry).not.toHaveBeenCalled()")
		);
	}

	#[test]
	fn rewrite_validation_maps_existing_errors_across_utf8_and_multiline_edits() {
		let source = format!("const café = \"原始\";\n{TYPED_JEST}");
		let ast = SupportLang::TypeScript.ast_grep(&source);
		let old = "\"原始\"";
		let edit = Edit {
			position:       source.find(old).unwrap(),
			deleted_length: old.len(),
			inserted_text:  "\"改写\"\n  + \"另一个值\"".as_bytes().to_vec(),
		};
		let output = apply_edits(&source, [&edit]).expect("replacement bytes should apply");
		validate_rewrite(&ast, &output, [&edit].into_iter())
			.expect("byte offsets, not old line numbers, identify the unchanged recovery node");
		assert!(output.starts_with("const café = \"改写\"\n  + \"另一个值\";\n"));
	}

	#[test]
	fn rewrite_validation_rejects_new_or_touched_recovery_nodes() {
		let ast = SupportLang::TypeScript.ast_grep(TYPED_JEST);
		let old = "root.settingsStore.setRetryFunc";
		let invalid_edit = Edit {
			position:       TYPED_JEST.find(old).unwrap(),
			deleted_length: old.len(),
			inserted_text:  b"root.settingsStore.requestReadRetry(".to_vec(),
		};
		let invalid = apply_edits(TYPED_JEST, [&invalid_edit]).unwrap();
		assert!(validate_rewrite(&ast, &invalid, [&invalid_edit].into_iter()).is_err());

		let comma = TYPED_JEST.find("\",\n").unwrap() + 1;
		let touching = Edit { position: comma, deleted_length: 1, inserted_text: Vec::new() };
		let repaired = apply_edits(TYPED_JEST, [&touching]).unwrap();
		assert!(validate_rewrite(&ast, &repaired, [&touching].into_iter()).is_err());
	}

	#[test]
	fn rewrite_validation_rejects_missing_tokens_in_previously_valid_source() {
		let source = "const value = legacyCall();\n";
		let ast = SupportLang::TypeScript.ast_grep(source);
		let edit = Edit {
			position:       source.find("legacyCall()").unwrap(),
			deleted_length: "legacyCall()".len(),
			inserted_text:  b"modernCall(".to_vec(),
		};
		let output = apply_edits(source, [&edit]).unwrap();
		assert!(validate_rewrite(&ast, &output, [&edit].into_iter()).is_err());
	}

	#[test]
	fn compile_pattern_matches_csharp_bare_identifier() {
		let pattern =
			compile_pattern("GetCompanyFence", None, &MatchStrictness::Smart, SupportLang::CSharp)
				.expect("C# identifier pattern should compile");
		let source = r#"
public class FacilityRepository
{
    public MobileFenceDTO GetCompanyFence(BaseDTO dto)
    {
        return new MobileFenceDTO();
    }
}
"#;
		let ast = SupportLang::CSharp.ast_grep(source);
		let matches = ast.root().find_all(pattern).collect::<Vec<_>>();

		assert_eq!(matches.len(), 1);
		assert_eq!(matches[0].text(), "GetCompanyFence");
	}

	#[test]
	fn compile_pattern_matches_csharp_method_declaration_fragment() {
		let pattern = compile_pattern(
			"public MobileFenceDTO GetCompanyFence(BaseDTO $DTO) { $$$BODY }",
			None,
			&MatchStrictness::Smart,
			SupportLang::CSharp,
		)
		.expect("C# method pattern should compile");
		let source = r#"
public class FacilityRepository
{
    public MobileFenceDTO GetCompanyFence(BaseDTO dto)
    {
        return new MobileFenceDTO();
    }
}
"#;
		let ast = SupportLang::CSharp.ast_grep(source);
		let matches = ast.root().find_all(pattern).collect::<Vec<_>>();

		assert_eq!(matches.len(), 1);
		assert!(
			matches[0]
				.text()
				.starts_with("public MobileFenceDTO GetCompanyFence")
		);
	}

	#[test]
	fn rewrite_patterns_preserve_language_metavariables() {
		for (language, pattern, expected) in [
			(SupportLang::CSharp, "TxnDate = $VALUE", vec!["VALUE"]),
			(SupportLang::TypeScript, "const $NAME = $VALUE", vec!["NAME", "VALUE"]),
			(SupportLang::EmacsLisp, "(message $FORMAT $ARG)", vec!["ARG", "FORMAT"]),
		] {
			let compiled = compile_rewrite_pattern(pattern, None, &MatchStrictness::Smart, language)
				.expect("rewrite pattern should retain its captures");
			let mut found = compiled.defined_vars().into_iter().collect::<Vec<_>>();
			found.sort_unstable();
			assert_eq!(found, expected);
		}
	}

	#[test]
	fn emacs_lisp_pattern_binds_metavariables() {
		let lang = SupportLang::EmacsLisp;
		let pattern = compile_pattern("(defun $NAME $$$BODY)", None, &MatchStrictness::Smart, lang)
			.expect("elisp pattern should compile");
		let ast = lang.ast_grep("(defun greet (name)\n  (message \"Hello %s\" name)\n)");
		let matched = ast.root().find(pattern).expect("defun should match");
		let env = HashMap::<String, String>::from(matched.get_env().clone());
		assert_eq!(env.get("NAME").map(String::as_str), Some("greet"));
	}

	#[test]
	fn emacs_lisp_rewrite_substitutes_captures() {
		let rules =
			[("(message $FORMAT $ARG)".to_owned(), "(format-message $FORMAT $ARG)".to_owned())];
		let rewrite = Rewrite {
			rules:               &rules,
			lang:                None,
			selector:            None,
			strictness:          MatchStrictness::Smart,
			max_replacements:    usize::MAX,
			max_files:           usize::MAX,
			fail_on_parse_error: false,
			skip_overlaps:       false,
			mode:                Mode::Render,
		};
		let edit = search::rewrite_source(
			"(defun greet (name)\n  (message \"Hello %s\" name))\n",
			SupportLang::EmacsLisp,
			&rewrite,
			&CancellationToken::new(),
		)
		.expect("rewrite succeeds");
		assert_eq!(edit.changes.len(), 1);
		assert_eq!(edit.content, "(defun greet (name)\n  (format-message \"Hello %s\" name))\n");
	}

	#[test]
	fn resolves_supported_language_aliases() {
		assert_eq!(resolve_supported_lang("ts").ok(), Some(SupportLang::TypeScript));
		assert_eq!(resolve_supported_lang("jsx").ok(), Some(SupportLang::JavaScript));
		assert_eq!(resolve_supported_lang("rs").ok(), Some(SupportLang::Rust));
		assert_eq!(resolve_supported_lang("kotlin").ok(), Some(SupportLang::Kotlin));
		assert_eq!(resolve_supported_lang("bash").ok(), Some(SupportLang::Bash));
		assert_eq!(resolve_supported_lang("c").ok(), Some(SupportLang::C));
		assert_eq!(resolve_supported_lang("cpp").ok(), Some(SupportLang::Cpp));
		assert_eq!(resolve_supported_lang("tla").ok(), Some(SupportLang::Tlaplus));
		assert_eq!(resolve_supported_lang("pluscal").ok(), Some(SupportLang::Tlaplus));
		assert_eq!(resolve_supported_lang("emacs-lisp").ok(), Some(SupportLang::EmacsLisp));
		assert_eq!(resolve_supported_lang("elisp").ok(), Some(SupportLang::EmacsLisp));
		assert_eq!(resolve_supported_lang("el").ok(), Some(SupportLang::EmacsLisp));
		assert_eq!(resolve_supported_lang("f90").ok(), Some(SupportLang::Fortran));
		assert!(resolve_supported_lang("brainfuck").is_err());
	}

	#[test]
	fn apply_edits_applies_non_overlapping_edits() {
		let source = "const answer = 41;";
		let edits = vec![
			Edit::<String> { position: 6, deleted_length: 6, inserted_text: b"value".to_vec() },
			Edit::<String> { position: 15, deleted_length: 2, inserted_text: b"42".to_vec() },
		];
		let output = apply_edits(source, &edits).expect("edits should apply");
		assert_eq!(output, "const value = 42;");
	}

	#[test]
	fn apply_edits_rejects_overlaps() {
		let source = "abcdef";
		let edits = vec![
			Edit::<String> { position: 1, deleted_length: 3, inserted_text: b"x".to_vec() },
			Edit::<String> { position: 2, deleted_length: 1, inserted_text: b"y".to_vec() },
		];
		assert!(apply_edits(source, &edits).is_err());
	}

	#[test]
	fn apply_edits_dedupes_identical_edits() {
		let source = "abcdef";
		let edits = vec![
			Edit::<String> { position: 1, deleted_length: 3, inserted_text: b"x".to_vec() },
			Edit::<String> { position: 1, deleted_length: 3, inserted_text: b"x".to_vec() },
		];
		let output = apply_edits(source, &edits).expect("identical edits should collapse to one");
		assert_eq!(output, "axef");
	}
}
