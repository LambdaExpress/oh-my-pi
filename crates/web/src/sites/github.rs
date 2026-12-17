//! GitHub repository pages, files, commits, issues, pull requests and workflow
//! runs.

mod actions;
mod commit;
mod issues;

use std::fmt::Write as _;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use url::Url;

use super::{
	Action, Context, Done, Fetch, Site, arr_of, decode_segment, fetch, segment, str_of, u64_of,
};

pub const SITE: Site = Site { name: "github", open };

struct Repo<'a> {
	owner: &'a str,
	name:  &'a str,
}

impl Repo<'_> {
	fn endpoint(&self) -> String {
		format!("/repos/{}/{}", self.owner, self.name)
	}

	fn raw_root(&self) -> String {
		format!("https://raw.githubusercontent.com/{}/{}", self.owner, self.name)
	}
}

fn open(url: &Url, context: &Context) -> Option<Action> {
	if url.host_str()? != "github.com" {
		return None;
	}
	let mut parts = url.path_segments()?.filter(|part| !part.is_empty());
	let repo = Repo { owner: parts.next()?, name: parts.next()? };
	match parts.next() {
		None => repository(context, repo.endpoint()),
		Some(section @ ("blob" | "tree")) => {
			ref_path(context, repo, join_path(parts), section == "blob")
		},
		Some("commit") => commit::read(context, repo, parts.next()?),
		Some(section @ ("issues" | "pull")) => {
			let pull = section == "pull";
			let Some(part) = parts.next() else {
				return issues::list(context, repo, url, pull);
			};
			if let Some(number) = number(Some(part)) {
				return issues::read(context, repo, number, pull);
			}
			// `pull/7.diff` and `pull/7.patch` are the pull's diff and patch; any
			// other segment (`7.diff` on an issue, a stray `7:10-20`) is no page
			// this handler knows.
			let (number_part, format) = part.rsplit_once('.').filter(|_| pull)?;
			let accept = match format {
				"diff" => "application/vnd.github.diff",
				"patch" => "application/vnd.github.patch",
				_ => return None,
			};
			pull_diff(context, &repo, number(Some(number_part))?, accept)
		},
		Some("pulls") => issues::list(context, repo, url, true),
		Some("actions") if parts.next() == Some("runs") => {
			let run = number(parts.next())?;
			if matches!(parts.next(), Some("job" | "jobs"))
				&& let Some(job) = number(parts.next())
			{
				actions::job(context, repo, run, job)
			} else {
				actions::run(context, repo, run)
			}
		},
		_ => None,
	}
}

/// A pull request's diff or patch text, as the GitHub API renders it for
/// `accept`.
fn pull_diff(context: &Context, repo: &Repo<'_>, number: u64, accept: &str) -> Option<Action> {
	let request = Fetch::get(format!("https://api.github.com{}/pulls/{number}", repo.endpoint()))
		.header("Accept", accept)
		.bearer(context.credential("github"));
	fetch(request, move |reply, _| {
		let mut done = api_done(reply.body_text()?, "github-pr-diff");
		done.truncated = reply.truncated;
		done.finish()
	})
}

fn number(part: Option<&str>) -> Option<u64> {
	let part = part?;
	if !part.bytes().all(|b| b.is_ascii_digit()) {
		return None;
	}
	part.parse().ok()
}

fn join_path<'a>(mut parts: impl Iterator<Item = &'a str>) -> String {
	let Some(first) = parts.next() else {
		return String::new();
	};
	let mut path = first.to_owned();
	for part in parts {
		path.push('/');
		path.push_str(part);
	}
	path
}

fn raw_url(root: &str, reference: &str, path: &str) -> String {
	let mut url = String::with_capacity(root.len() + (reference.len() + path.len()) * 3 + 2);
	url.push_str(root);
	url.push('/');
	append_encoded(&mut url, reference, false);
	url.push('/');
	append_encoded(&mut url, path, true);
	url
}

fn append_encoded(out: &mut String, value: &str, path: bool) {
	for byte in value.bytes() {
		if byte.is_ascii_alphanumeric()
			|| matches!(byte, b'-' | b'.' | b'_' | b'~')
			|| path && byte == b'/'
		{
			out.push(byte as char);
		} else {
			let _ = write!(out, "%{byte:02X}");
		}
	}
}

fn ref_path(context: &Context, repo: Repo<'_>, tail: String, blob: bool) -> Option<Action> {
	let mut tail = tail;
	if tail.contains('%') {
		tail = decode_segment(&tail)?.into_owned();
	}
	let endpoint = repo.endpoint();
	let raw_root = repo.raw_root();
	if tail.is_empty() {
		return (!blob)
			.then(|| tree(context, endpoint, raw_root, None, String::new()))
			.flatten();
	}
	let prefix = segment(tail.split('/').next()?);
	fetch(
		api(context, format_args!("{endpoint}/git/matching-refs/heads/{prefix}")),
		move |reply, context| {
			let heads = reply.json_value()?;
			heads.as_array()?;
			fetch(
				api(context, format_args!("{endpoint}/git/matching-refs/tags/{prefix}")),
				move |reply, context| {
					let tags = reply.json_value()?;
					let mut matches = Vec::new();
					for item in heads.as_array()?.iter().chain(tags.as_array()?) {
						let Some(name) = str_of(item, "ref") else {
							continue;
						};
						let Some(reference) = name
							.strip_prefix("refs/heads/")
							.or_else(|| name.strip_prefix("refs/tags/"))
						else {
							continue;
						};
						if (tail == reference
							|| tail
								.strip_prefix(reference)
								.is_some_and(|rest| rest.starts_with('/')))
							&& !matches.iter().any(|&(seen, _)| seen == name)
						{
							matches.push((name, reference));
						}
					}
					if matches.len() > 1 {
						let mut md = String::from("GitHub URL matches multiple repository refs: ");
						for (i, (name, _)) in matches.iter().enumerate() {
							if i > 0 {
								md.push_str(", ");
							}
							let _ = write!(md, "`{name}`");
						}
						md.push_str(
							".\nUse the GitHub contents API with an explicit ref to disambiguate this \
							 ref/path boundary.",
						);
						return Done::new(md, "github-ref-ambiguous").finish();
					}
					if let Some((_, reference)) = matches.first() {
						let reference = (*reference).to_owned();
						let path = if tail.len() == reference.len() {
							String::new()
						} else {
							tail.drain(..=reference.len());
							tail
						};
						return resolved_path(context, endpoint, raw_root, reference, path, blob);
					}
					let path = if let Some(boundary) = tail.find('/') {
						tail.drain(..=boundary);
						tail
					} else {
						String::new()
					};
					fetch(
						api(context, format_args!("{endpoint}/commits/{prefix}")),
						move |reply, context| {
							let commit = reply.json_value()?;
							let reference = str_of(&commit, "sha")?.to_owned();
							resolved_path(context, endpoint, raw_root, reference, path, blob)
						},
					)
				},
			)
		},
	)
}

fn resolved_path(
	context: &Context,
	endpoint: String,
	raw_root: String,
	reference: String,
	path: String,
	blob: bool,
) -> Option<Action> {
	if !blob {
		return tree(context, endpoint, raw_root, Some(reference), path);
	}
	let file = raw_url(&raw_root, &reference, &path);
	fetch(Fetch::get(file.clone()), move |reply, _| {
		let mut done =
			Done::new(reply.body_text()?, "github-raw").note(format!("Fetched raw: {file}"));
		done.url = Some(file);
		done.truncated = reply.truncated;
		done.finish()
	})
}

fn api(context: &Context, endpoint: impl std::fmt::Display) -> Fetch {
	Fetch::get(format!("https://api.github.com{endpoint}"))
		.header("Accept", "application/vnd.github.v3+json")
		.bearer(context.credential("github"))
}

fn api_done(markdown: String, method: &'static str) -> Done {
	Done::new(markdown, method).note("Fetched via GitHub API")
}

fn login(data: &Value) -> &str {
	str_of(&data["user"], "login").unwrap_or("ghost")
}

fn repository(context: &Context, endpoint: String) -> Option<Action> {
	fetch(api(context, &endpoint), move |reply, context| {
		let repo = reply.json_value()?;
		let mut md = format!("# {}\n\n", str_of(&repo, "full_name")?);
		if let Some(description) = str_of(&repo, "description") {
			let _ = write!(md, "{description}\n\n");
		}
		let count = |key| u64_of(&repo, key).unwrap_or(0);
		let _ = writeln!(
			md,
			"Stars: {} · Forks: {} · Issues: {}",
			count("stargazers_count"),
			count("forks_count"),
			count("open_issues_count"),
		);
		if let Some(language) = str_of(&repo, "language") {
			let _ = writeln!(md, "Language: {language}");
		}
		if let Some(license) = str_of(&repo["license"], "name") {
			let _ = writeln!(md, "License: {license}");
		}
		md.push_str("\n---\n\n");
		fetch(
			api(context, format_args!("{endpoint}/git/trees/HEAD?recursive=1")),
			move |reply, context| {
				if let Some(data) = reply.json_value()
					&& let Some(tree) = data["tree"].as_array()
				{
					md.push_str("## Files\n\n```\n");
					for item in tree.iter().take(100) {
						let prefix = if item["type"] == "tree" {
							"[dir] "
						} else {
							"      "
						};
						let _ = writeln!(md, "{prefix}{}", str_of(item, "path").unwrap_or_default());
					}
					if tree.len() > 100 {
						let _ = writeln!(md, "[…{} files elided…]", tree.len() - 100);
					}
					md.push_str("```\n\n");
				}
				fetch(api(context, format_args!("{endpoint}/readme")), move |reply, _| {
					if let Some(mut readme) = reply.json_value()
						&& readme["encoding"] == "base64"
						&& let Some(Value::String(mut content)) =
							readme.get_mut("content").map(Value::take)
					{
						// GitHub wraps base64 at 60 characters per line.
						content.retain(|c| !c.is_ascii_whitespace());
						if let Ok(decoded) = STANDARD.decode(content) {
							let _ = write!(md, "## README\n\n{}", String::from_utf8_lossy(&decoded));
						}
					}
					api_done(md, "github-repo").finish()
				})
			},
		)
	})
}

fn tree(
	context: &Context,
	endpoint: String,
	raw_root: String,
	reference: Option<String>,
	path: String,
) -> Option<Action> {
	fetch(api(context, &endpoint), move |reply, context| {
		let repo = reply.json_value()?;
		let name = str_of(&repo, "full_name")?.to_owned();
		let reference = reference.or_else(|| str_of(&repo, "default_branch").map(str::to_owned))?;
		Tree { endpoint, raw_root, name, reference, path }.contents(context)
	})
}

struct Tree {
	endpoint:  String,
	raw_root:  String,
	name:      String,
	reference: String,
	path:      String,
}

impl Tree {
	fn contents(self, context: &Context) -> Option<Action> {
		let mut endpoint = String::with_capacity(
			self.endpoint.len() + (self.path.len() + self.reference.len()) * 3 + 15,
		);
		endpoint.push_str(&self.endpoint);
		endpoint.push_str("/contents/");
		append_encoded(&mut endpoint, &self.path, true);
		endpoint.push_str("?ref=");
		append_encoded(&mut endpoint, &self.reference, false);
		let request = api(context, endpoint);
		fetch(request, move |reply, _context| {
			let path = self.path.as_str();
			let mut contents = reply.json_value()?;
			if contents.is_object() {
				// A tree URL naming a file serves that file instead of a listing.
				return fetch(
					Fetch::get(raw_url(&self.raw_root, &self.reference, path)),
					|reply, _| {
						let mut done = api_done(reply.body_text()?, "github-tree");
						done.truncated = reply.truncated;
						done.finish()
					},
				);
			}
			let items = contents.as_array_mut()?;
			items.sort_unstable_by(|a, b| {
				let a_dir = a["type"] == "dir";
				let b_dir = b["type"] == "dir";
				let a = str_of(a, "name").unwrap_or_default();
				let b = str_of(b, "name").unwrap_or_default();
				b_dir.cmp(&a_dir).then_with(|| {
					a.chars()
						.flat_map(char::to_lowercase)
						.cmp(b.chars().flat_map(char::to_lowercase))
						.then_with(|| b.cmp(a))
				})
			});
			let dir = if path.is_empty() { "(root)" } else { path };
			let mut md = format!(
				"# {}/{dir}\n\n**Branch:** {}\n\n## Contents\n\n```\n",
				self.name, self.reference
			);
			let mut readme = None;
			for item in items {
				let name = str_of(item, "name")?;
				let prefix = if item["type"] == "dir" {
					"[dir] "
				} else {
					"      "
				};
				let _ = write!(md, "{prefix}{name}");
				if item["type"] == "file" {
					if let Some(size) = u64_of(item, "size").filter(|size| *size > 0) {
						let _ = write!(md, " ({size} bytes)");
					}
					if readme.is_none() && name.eq_ignore_ascii_case("readme.md") {
						readme = Some(name);
					}
				}
				md.push('\n');
			}
			md.push_str("```\n\n");
			let Some(readme) = readme else {
				return api_done(md, "github-tree").finish();
			};
			let mut raw = raw_url(&self.raw_root, &self.reference, path);
			if !raw.ends_with('/') {
				raw.push('/');
			}
			append_encoded(&mut raw, readme, false);
			fetch(Fetch::get(raw), move |reply, _| {
				let text = reply.body_text();
				if let Some(text) = text.as_deref() {
					let _ = write!(md, "---\n\n## README\n\n{text}");
				}
				let mut done = api_done(md, "github-tree");
				done.truncated = text.is_some() && reply.truncated;
				done.finish()
			})
		})
	}
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::super::{Fetched, testing::run};

	#[test]
	fn a_tree_resolves_branch_slashes_but_declines_if_no_ref_can_list_it() {
		let url = "https://github.com/o/r/tree/feature/docs/guide";
		let done = run(url, |request| match request.url.as_str() {
			"https://api.github.com/repos/o/r/git/matching-refs/heads/feature" => {
				Fetched::json(&json!([{"ref": "refs/heads/feature/docs"}]))
			},
			"https://api.github.com/repos/o/r/git/matching-refs/tags/feature" => {
				Fetched::json(&json!([]))
			},
			"https://api.github.com/repos/o/r" => {
				Fetched::json(&json!({"full_name": "o/r", "default_branch": "main"}))
			},
			"https://api.github.com/repos/o/r/contents/guide?ref=feature%2Fdocs" => {
				Fetched::json(&json!([
					{"type": "file", "name": "README.md", "size": 20},
					{"type": "dir", "name": "samples", "size": 0},
				]))
			},
			"https://raw.githubusercontent.com/o/r/feature%2Fdocs/guide/README.md" => {
				assert!(
					request
						.headers
						.iter()
						.all(|(name, _)| name != "Authorization")
				);
				Fetched::text("text/plain", "# Guide\n\nThe directory README.")
			},
			url => panic!("unexpected request: {url}"),
		})
		.unwrap();
		assert_eq!(done.method, "github-tree");
		assert!(
			done
				.markdown
				.starts_with("# o/r/guide\n\n**Branch:** feature/docs")
		);
		assert!(
			done
				.markdown
				.contains("[dir] samples\n      README.md (20 bytes)")
		);
		assert!(done.markdown.contains("## README\n\n# Guide"));
		assert_eq!(
			run(url, |request| match request.url.as_str() {
				"https://api.github.com/repos/o/r/git/matching-refs/heads/feature" => {
					Fetched::json(&json!([{"ref": "refs/heads/feature/docs"}]))
				},
				"https://api.github.com/repos/o/r/git/matching-refs/tags/feature" => {
					Fetched::json(&json!([]))
				},
				"https://api.github.com/repos/o/r" => {
					Fetched::json(&json!({"full_name": "o/r", "default_branch": "main"}))
				},
				"https://api.github.com/repos/o/r/contents/guide?ref=feature%2Fdocs" => {
					Fetched::status(404)
				},
				url => panic!("unexpected request: {url}"),
			}),
			None,
		);
	}

	#[test]
	fn a_blob_uses_a_tag_with_slashes_and_encodes_the_file_path() {
		let raw = "https://raw.githubusercontent.com/o/r/release%2Fdocs/%E6%8C%87%E5%8D%97%20%231.md";
		let done =
			run("https://github.com/o/r/blob/release/docs/%E6%8C%87%E5%8D%97%20%231.md", |request| {
				match request.url.as_str() {
					"https://api.github.com/repos/o/r/git/matching-refs/heads/release" => {
						Fetched::json(&json!([]))
					},
					"https://api.github.com/repos/o/r/git/matching-refs/tags/release" => {
						Fetched::json(&json!([{"ref": "refs/tags/release/docs"}]))
					},
					url if url == raw => {
						assert!(
							request
								.headers
								.iter()
								.all(|(name, _)| name != "Authorization")
						);
						Fetched::text("text/plain", "# Unicode guide\n\nThe release file.")
					},
					url => panic!("unexpected request: {url}"),
				}
			})
			.unwrap();
		assert_eq!(done.method, "github-raw");
		assert_eq!(done.url.as_deref(), Some(raw));
		assert!(
			done
				.markdown
				.contains("# Unicode guide\n\nThe release file.")
		);
	}

	#[test]
	fn an_ambiguous_ref_boundary_reports_refs_instead_of_guessing_a_path() {
		let done = run("https://github.com/o/r/tree/feature/docs/guide", |request| {
			match request.url.as_str() {
				"https://api.github.com/repos/o/r/git/matching-refs/heads/feature" => {
					Fetched::json(&json!([
						{"ref": "refs/heads/feature"},
						{"ref": "refs/heads/feature/docs"},
					]))
				},
				"https://api.github.com/repos/o/r/git/matching-refs/tags/feature" => {
					Fetched::json(&json!([]))
				},
				url => panic!("unexpected request: {url}"),
			}
		})
		.unwrap();
		assert_eq!(done.method, "github-ref-ambiguous");
		assert!(done.markdown.contains("`refs/heads/feature`"));
		assert!(done.markdown.contains("`refs/heads/feature/docs`"));
		assert!(done.markdown.contains("explicit ref"));
	}

	#[test]
	fn a_merged_pull_keeps_paginated_issue_comments_when_the_last_page_fails() {
		let mut pages = 0;
		let done = run("https://github.com/o/r/pull/7", |request| match request.url.as_str() {
			"https://api.github.com/repos/o/r/pulls/7" => {
				assert!(
					request
						.headers
						.iter()
						.any(|(name, value)| name == "Authorization" && value == "Bearer token")
				);
				Fetched::json(&json!({
					"title": "Improve docs", "number": 7, "state": "closed", "merged": true,
					"user": null, "body": "Fix links", "comments": 101,
					"labels": [{"name": "documentation"}], "created_at": "2025-01-01", "updated_at": "2025-01-02"
				}))
			},
			"https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=1" => {
				pages += 1;
				Fetched::json(&json!(vec![
					json!({"user": null, "created_at": "2025-01-02", "body": "Looks good"});
					100
				]))
			},
			"https://api.github.com/repos/o/r/issues/7/comments?per_page=100&page=2" => {
				pages += 1;
				Fetched::status(503)
			},
			url => panic!("unexpected request: {url}"),
		})
		.unwrap();
		assert_eq!(pages, 2);
		assert_eq!(done.method, "github-pr");
		assert!(done.markdown.contains("**#7** · merged · opened by @ghost"));
		assert!(done.markdown.contains("Labels: documentation"));
		assert!(
			done
				.markdown
				.contains("## Comments (100 of 101)\n\n### @ghost · 2025-01-02\n\nLooks good")
		);
	}

	#[test]
	fn a_pull_diff_or_patch_url_reads_that_text_and_other_segments_decline() {
		for (format, accept) in
			[("diff", "application/vnd.github.diff"), ("patch", "application/vnd.github.patch")]
		{
			let done = run(&format!("https://github.com/o/r/pull/7.{format}"), |request| {
				assert_eq!(request.url, "https://api.github.com/repos/o/r/pulls/7");
				assert!(
					request
						.headers
						.iter()
						.any(|(name, value)| name == "Accept" && value == accept)
				);
				Fetched::text("text/plain", "diff --git a/x b/x\n+added")
			})
			.unwrap();
			assert_eq!(done.method, "github-pr-diff");
			assert!(done.markdown.contains("+added"));
		}
		for url in [
			"https://github.com/o/r/pull/7:10-20",
			"https://github.com/o/r/pull/7.txt",
			"https://github.com/o/r/issues/7.diff",
		] {
			assert!(
				run(url, |request| panic!("unexpected request: {}", request.url)).is_none(),
				"{url}"
			);
		}
	}

	#[test]
	fn a_workflow_job_uses_its_run_and_embeds_cleaned_logs_and_elapsed_steps() {
		let done = run("https://github.com/o/r/actions/runs/46/jobs/5", |request| match request.url.as_str() {
			"https://api.github.com/repos/o/r/actions/jobs/5" => Fetched::json(&json!({
				"id": 5, "run_id": 47, "name": "build | test", "status": "completed", "conclusion": "failure",
				"started_at": "2025-01-02T09:01:04Z", "completed_at": "2025-01-02T09:03:05Z",
				"steps": [{
					"number": 1, "name": "Run | lint", "status": "completed", "conclusion": "failure",
					"started_at": "2025-01-02T09:01:08Z", "completed_at": "2025-01-02T09:02:09Z"
				}]
			})),
			"https://api.github.com/repos/o/r/actions/runs/47" => Fetched::json(&json!({
				"run_number": 3, "run_attempt": 2, "name": "CI", "status": "completed", "conclusion": "failure",
				"created_at": "2025-01-02T09:00:00Z", "updated_at": "2025-01-02T09:03:05Z"
			})),
			"https://api.github.com/repos/o/r/actions/jobs/5/logs" => {
				let mut reply = Fetched::text("text/plain", "\u{feff}2025-01-02T09:02:09.146Z lint failed\nuntimed\n");
				reply.truncated = true;
				reply
			},
			url => panic!("unexpected request: {url}"),
		})
		.unwrap();
		assert_eq!(done.method, "github-actions-job");
		assert!(
			done
				.markdown
				.contains("**Run:** #3 (attempt 2) · completed (failure)")
		);
		assert!(
			done
				.markdown
				.contains("**Job:** build \\| test · completed (failure) · 02:01")
		);
		assert!(
			done
				.markdown
				.contains("| 1 | Run \\| lint | completed | failure | 01:01 |")
		);
		assert!(done.markdown.ends_with("## Logs\n\nlint failed\nuntimed\n"));
		assert!(done.truncated);
	}
}
