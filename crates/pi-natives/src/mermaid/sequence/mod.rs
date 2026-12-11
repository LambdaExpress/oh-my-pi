//! Mermaid sequence-diagram parser and column-based terminal renderer.

use crate::mermaid::{
	ansi::{CharRole, ColorMode, Theme},
	canvas::{Canvas, Cell, RoleCanvas, to_cells},
	flowchart::AsciiConfig,
	text::{display_width, line_count, max_line_width, split_lines},
};

pub mod parser;

/// Kind of an actor declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActorKind {
	Participant,
	Actor,
}

/// Actor or participant in declaration order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Actor {
	pub id:    String,
	pub label: String,
	pub kind:  ActorKind,
}

/// Complete message operator, preserving its line and arrowhead spellings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageArrowKind {
	SolidFilled,
	DashedFilled,
	SolidOpen,
	DashedOpen,
	SolidCross,
	DashedCross,
}

impl MessageArrowKind {
	fn from_operator(operator: &str) -> Option<Self> {
		Some(match operator {
			"->>" => Self::SolidFilled,
			"-->>" => Self::DashedFilled,
			"->" | "-)" => Self::SolidOpen,
			"-->" | "--)" => Self::DashedOpen,
			"-x" => Self::SolidCross,
			"--x" => Self::DashedCross,
			_ => return None,
		})
	}

	const fn dashed(self) -> bool {
		matches!(self, Self::DashedFilled | Self::DashedOpen | Self::DashedCross)
	}

	const fn filled(self) -> bool {
		matches!(self, Self::SolidFilled | Self::DashedFilled | Self::SolidCross | Self::DashedCross)
	}
}

/// Chronological message between two actors.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Message {
	pub from:       String,
	pub to:         String,
	pub label:      String,
	pub arrow:      MessageArrowKind,
	pub activate:   bool,
	pub deactivate: bool,
}

/// Sequence block keyword.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockKind {
	Loop,
	Alt,
	Opt,
	Par,
	Critical,
	Break,
	Rect,
}

impl BlockKind {
	fn from_keyword(keyword: &str) -> Self {
		match keyword {
			"loop" => Self::Loop,
			"alt" => Self::Alt,
			"opt" => Self::Opt,
			"par" => Self::Par,
			"critical" => Self::Critical,
			"break" => Self::Break,
			"rect" => Self::Rect,
			_ => unreachable!("sequence parser only accepts known block keywords"),
		}
	}

	const fn keyword(self) -> &'static str {
		match self {
			Self::Loop => "loop",
			Self::Alt => "alt",
			Self::Opt => "opt",
			Self::Par => "par",
			Self::Critical => "critical",
			Self::Break => "break",
			Self::Rect => "rect",
		}
	}
}

/// Structural frame and its enclosing block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block {
	pub kind:     BlockKind,
	pub label:    String,
	pub parent:   Option<usize>,
	pub dividers: Vec<String>,
}

/// Placement of a note relative to its actor lifeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotePosition {
	Left,
	Right,
	Over,
}

/// Note attached to one or more actors.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
	pub actor_ids: Vec<String>,
	pub text:      String,
	pub position:  NotePosition,
}

/// Source order, including structural boundaries that can occur between notes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SequenceEvent {
	Message(usize),
	Note(usize),
	BlockStart(usize),
	BlockDivider { block: usize, divider: usize },
	BlockEnd(usize),
}

/// Parsed logical sequence diagram.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SequenceDiagram {
	pub actors:   Vec<Actor>,
	pub messages: Vec<Message>,
	pub blocks:   Vec<Block>,
	pub notes:    Vec<Note>,
	pub events:   Vec<SequenceEvent>,
}

#[derive(Debug)]
struct NoteLayout {
	x:      i32,
	y:      i32,
	width:  i32,
	height: i32,
	lines:  Vec<String>,
}

#[derive(Debug)]
struct BlockLayout {
	top:       i32,
	bottom:    Option<i32>,
	left:      i32,
	right:     i32,
	divider_y: Vec<i32>,
}

impl BlockLayout {
	fn include(&mut self, left: i32, right: i32) {
		self.left = self.left.min(left);
		self.right = self.right.max(right);
	}
}

/// Render a Mermaid sequence diagram using the configured terminal glyph set.
pub fn render(text: &str, config: &AsciiConfig, mode: ColorMode, theme: &Theme) -> String {
	let diagram = parser::parse_sequence_diagram(text);
	if diagram.actors.is_empty() {
		return String::new();
	}

	let use_ascii = config.use_ascii;
	let (h, v, tl, tr, bl, br, jt, jb, jl, jr) = if use_ascii {
		('-', '|', '+', '+', '+', '+', '+', '+', '+', '+')
	} else {
		('─', '│', '┌', '┐', '└', '┘', '┬', '┴', '├', '┤')
	};
	let actor_index = |id: &str| diagram.actors.iter().position(|actor| actor.id == id);
	let box_pad = 1_i32;
	let actor_box_widths: Vec<i32> = diagram
		.actors
		.iter()
		.map(|actor| max_line_width(&actor.label) as i32 + 2 * box_pad + 2)
		.collect();
	let half_box: Vec<i32> = actor_box_widths
		.iter()
		.map(|width| (width + 1) / 2)
		.collect();
	let actor_box_h = diagram
		.actors
		.iter()
		.map(|actor| line_count(&actor.label) as i32 + 2)
		.max()
		.unwrap_or(3)
		.max(3);

	let mut adjacent_max_width = vec![0_i32; diagram.actors.len().saturating_sub(1)];
	for message in &diagram.messages {
		let (Some(from), Some(to)) = (actor_index(&message.from), actor_index(&message.to)) else {
			continue;
		};
		if from == to {
			continue;
		}
		let low = from.min(to);
		let high = from.max(to);
		let needed = max_line_width(&message.label) as i32 + 4;
		let gaps = (high - low) as i32;
		let per_gap = (needed + gaps - 1) / gaps;
		for gap in &mut adjacent_max_width[low..high] {
			*gap = (*gap).max(per_gap);
		}
	}

	let mut lifeline_x = vec![half_box[0]];
	for index in 1..diagram.actors.len() {
		let gap = (half_box[index - 1] + half_box[index] + 2)
			.max(adjacent_max_width[index - 1] + 2)
			.max(10);
		lifeline_x.push(lifeline_x[index - 1] + gap);
	}

	let mut message_arrow_y = vec![0_i32; diagram.messages.len()];
	let mut message_label_y = vec![0_i32; diagram.messages.len()];
	let mut block_layouts: Vec<BlockLayout> = diagram
		.blocks
		.iter()
		.map(|block| BlockLayout {
			top:       0,
			bottom:    None,
			left:      i32::MAX,
			right:     i32::MIN,
			divider_y: vec![0; block.dividers.len()],
		})
		.collect();
	let mut note_positions = Vec::<NoteLayout>::new();
	let mut current_block: Option<usize> = None;
	let mut current_y = actor_box_h;

	for event in &diagram.events {
		match *event {
			SequenceEvent::BlockStart(index) => {
				current_y += 2;
				block_layouts[index].top = current_y - 1;
				current_block = Some(index);
			},
			SequenceEvent::BlockDivider { block, divider } => {
				current_y += 1;
				block_layouts[block].divider_y[divider] = current_y;
				current_y += 1;
			},
			SequenceEvent::BlockEnd(index) => {
				current_y += 1;
				block_layouts[index].bottom = Some(current_y);
				current_y += 1;
				current_block = diagram.blocks[index].parent;
			},
			SequenceEvent::Message(index) => {
				current_y += 1;
				let message = &diagram.messages[index];
				let message_lines = line_count(&message.label) as i32;
				if message.from == message.to {
					message_label_y[index] = current_y + 1;
					message_arrow_y[index] = current_y;
					current_y += 2 + message_lines;
				} else {
					message_label_y[index] = current_y;
					message_arrow_y[index] = current_y + message_lines;
					current_y += message_lines + 1;
				}
				if let Some(block) = current_block
					&& let (Some(from), Some(to)) =
						(actor_index(&message.from), actor_index(&message.to))
				{
					let from_x = lifeline_x[from];
					let to_x = lifeline_x[to];
					let label_width = max_line_width(&message.label) as i32;
					let midpoint = (from_x + to_x).div_euclid(2);
					let (label_left, label_right) = if from == to {
						(from_x, from_x + 6 + label_width)
					} else {
						let left = midpoint - label_width.div_euclid(2);
						(left, left + label_width - 1)
					};
					block_layouts[block]
						.include(from_x.min(to_x).min(label_left), from_x.max(to_x).max(label_right));
				}
			},
			SequenceEvent::Note(index) => {
				current_y += 1;
				let note = &diagram.notes[index];
				let lines: Vec<String> = split_lines(&note.text).map(str::to_owned).collect();
				let note_width = max_line_width(&note.text) as i32 + 4;
				let note_height = lines.len() as i32 + 2;
				let actor = note
					.actor_ids
					.first()
					.and_then(|id| actor_index(id))
					.unwrap_or(0);
				let x = match note.position {
					NotePosition::Left => lifeline_x[actor] - note_width - 1,
					NotePosition::Right => lifeline_x[actor] + 2,
					NotePosition::Over => {
						if let Some(other) = note.actor_ids.get(1).and_then(|id| actor_index(id)) {
							(lifeline_x[actor] + lifeline_x[other]).div_euclid(2)
								- note_width.div_euclid(2)
						} else {
							lifeline_x[actor] - note_width.div_euclid(2)
						}
					},
				}
				.max(0);
				if let Some(block) = current_block {
					let layout = &mut block_layouts[block];
					layout.include(x, x + note_width - 1);
					for id in &note.actor_ids {
						if let Some(actor) = actor_index(id) {
							layout.include(lifeline_x[actor], lifeline_x[actor]);
						}
					}
				}
				note_positions.push(NoteLayout {
					x,
					y: current_y,
					width: note_width,
					height: note_height,
					lines,
				});
				current_y += note_height;
			},
		}
	}

	// Children are declared after their parents. Pad each completed child before
	// including it in its parent so nested borders never share a column.
	for index in (0..diagram.blocks.len()).rev() {
		let block = &diagram.blocks[index];
		let layout = &mut block_layouts[index];
		if layout.bottom.is_none() {
			continue;
		}
		if layout.left > layout.right {
			layout.include(lifeline_x[0], *lifeline_x.last().unwrap());
		}
		layout.left -= 4;
		layout.right += 4;
		let header_width = block.kind.keyword().len() as i32
			+ if block.label.is_empty() {
				0
			} else {
				max_line_width(&block.label) as i32 + 3
			};
		let label_width = block
			.dividers
			.iter()
			.map(|label| max_line_width(label) as i32 + 2)
			.fold(header_width, i32::max);
		layout.right = layout.right.max(layout.left + label_width + 2);
		let (left, right) = (layout.left, layout.right);
		if let Some(parent) = block.parent {
			block_layouts[parent].include(left, right);
		}
	}

	let shift_x = -block_layouts
		.iter()
		.filter(|layout| layout.bottom.is_some())
		.map(|layout| layout.left)
		.min()
		.unwrap_or(0)
		.min(0);
	if shift_x > 0 {
		for x in &mut lifeline_x {
			*x += shift_x;
		}
		for note in &mut note_positions {
			note.x += shift_x;
		}
		for layout in &mut block_layouts {
			if layout.bottom.is_some() {
				layout.left += shift_x;
				layout.right += shift_x;
			}
		}
	}

	current_y += 1;
	let footer_y = current_y;
	let total_height = footer_y + actor_box_h;
	let mut total_width =
		lifeline_x.last().copied().unwrap_or(0) + half_box.last().copied().unwrap_or(0) + 2;
	for message in &diagram.messages {
		if message.from == message.to
			&& let Some(from) = actor_index(&message.from)
		{
			let self_right = lifeline_x[from] + 6 + 2 + display_width(&message.label) as i32;
			total_width = total_width.max(self_right + 1);
		}
	}
	for note in &note_positions {
		total_width = total_width.max(note.x + note.width + 1);
	}
	for layout in &block_layouts {
		if layout.bottom.is_some() {
			total_width = total_width.max(layout.right + 1);
		}
	}

	let mut canvas = Canvas::new(total_width + 1, total_height);
	let mut roles = RoleCanvas::new(total_width + 1, total_height);

	for &x in &lifeline_x {
		for y in actor_box_h..=footer_y {
			set_cell(&mut canvas, &mut roles, x, y, v, CharRole::Line);
		}
	}
	for (index, actor) in diagram.actors.iter().enumerate() {
		draw_actor_box(
			&mut canvas,
			&mut roles,
			lifeline_x[index],
			0,
			&actor.label,
			box_pad,
			(tl, tr, bl, br, h, v),
		);
		draw_actor_box(
			&mut canvas,
			&mut roles,
			lifeline_x[index],
			footer_y,
			&actor.label,
			box_pad,
			(tl, tr, bl, br, h, v),
		);
		if !use_ascii {
			set_cell(
				&mut canvas,
				&mut roles,
				lifeline_x[index],
				actor_box_h - 1,
				jt,
				CharRole::Junction,
			);
			set_cell(&mut canvas, &mut roles, lifeline_x[index], footer_y, jb, CharRole::Junction);
		}
	}

	for (message_index, message) in diagram.messages.iter().enumerate() {
		let (Some(from_index), Some(to_index)) =
			(actor_index(&message.from), actor_index(&message.to))
		else {
			continue;
		};
		let from_x = lifeline_x[from_index];
		let to_x = lifeline_x[to_index];
		let line_char = if message.arrow.dashed() {
			if use_ascii { '.' } else { '╌' }
		} else {
			h
		};
		if from_index == to_index {
			let y = message_arrow_y[message_index];
			let loop_width = 4;
			set_cell(&mut canvas, &mut roles, from_x, y, jl, CharRole::Junction);
			for x in from_x + 1..from_x + loop_width {
				set_cell(&mut canvas, &mut roles, x, y, line_char, CharRole::Line);
			}
			set_cell(
				&mut canvas,
				&mut roles,
				from_x + loop_width,
				y,
				if use_ascii { '+' } else { '┐' },
				CharRole::Corner,
			);
			set_cell(&mut canvas, &mut roles, from_x + loop_width, y + 1, v, CharRole::Line);
			let cells = to_cells(&message.label);
			set_cells(
				&mut canvas,
				&mut roles,
				from_x + loop_width + 2,
				y + 1,
				&cells,
				CharRole::Text,
				0,
				total_width,
			);
			let arrow = if use_ascii {
				'<'
			} else if message.arrow.filled() {
				'◀'
			} else {
				'◁'
			};
			set_cell(&mut canvas, &mut roles, from_x, y + 2, arrow, CharRole::Arrow);
			for x in from_x + 1..from_x + loop_width {
				set_cell(&mut canvas, &mut roles, x, y + 2, line_char, CharRole::Line);
			}
			set_cell(
				&mut canvas,
				&mut roles,
				from_x + loop_width,
				y + 2,
				if use_ascii { '+' } else { '┘' },
				CharRole::Corner,
			);
		} else {
			let label_y = message_label_y[message_index];
			let arrow_y = message_arrow_y[message_index];
			let midpoint = (from_x + to_x).div_euclid(2);
			for (line_index, line) in split_lines(&message.label).enumerate() {
				let cells = to_cells(line);
				let start = midpoint - (cells.len() as i32).div_euclid(2);
				set_cells(
					&mut canvas,
					&mut roles,
					start,
					label_y + line_index as i32,
					&cells,
					CharRole::Text,
					0,
					total_width,
				);
			}
			if from_x < to_x {
				for x in from_x + 1..to_x {
					set_cell(&mut canvas, &mut roles, x, arrow_y, line_char, CharRole::Line);
				}
				let arrow = if use_ascii {
					'>'
				} else if message.arrow.filled() {
					'▶'
				} else {
					'▷'
				};
				set_cell(&mut canvas, &mut roles, to_x, arrow_y, arrow, CharRole::Arrow);
			} else {
				for x in to_x + 1..from_x {
					set_cell(&mut canvas, &mut roles, x, arrow_y, line_char, CharRole::Line);
				}
				let arrow = if use_ascii {
					'<'
				} else if message.arrow.filled() {
					'◀'
				} else {
					'◁'
				};
				set_cell(&mut canvas, &mut roles, to_x, arrow_y, arrow, CharRole::Arrow);
			}
		}
	}

	for (block_index, block) in diagram.blocks.iter().enumerate() {
		let layout = &block_layouts[block_index];
		let Some(bottom) = layout.bottom else {
			continue;
		};
		let (top, left, right) = (layout.top, layout.left, layout.right);
		set_cell(&mut canvas, &mut roles, left, top, tl, CharRole::Border);
		for x in left + 1..right {
			set_cell(&mut canvas, &mut roles, x, top, h, CharRole::Border);
		}
		set_cell(&mut canvas, &mut roles, right, top, tr, CharRole::Border);
		let header = if block.label.is_empty() {
			block.kind.keyword().to_owned()
		} else {
			format!("{} [{}]", block.kind.keyword(), block.label)
		};
		for (line_index, line) in split_lines(&header).enumerate() {
			let y = top + line_index as i32;
			if y >= bottom {
				break;
			}
			let cells = to_cells(line);
			set_cells(&mut canvas, &mut roles, left + 1, y, &cells, CharRole::Text, left + 1, right);
		}
		set_cell(&mut canvas, &mut roles, left, bottom, bl, CharRole::Border);
		for x in left + 1..right {
			set_cell(&mut canvas, &mut roles, x, bottom, h, CharRole::Border);
		}
		set_cell(&mut canvas, &mut roles, right, bottom, br, CharRole::Border);
		for y in top + 1..bottom {
			set_cell(&mut canvas, &mut roles, left, y, v, CharRole::Border);
			set_cell(&mut canvas, &mut roles, right, y, v, CharRole::Border);
		}
		for (divider_index, divider) in block.dividers.iter().enumerate() {
			let y = layout.divider_y[divider_index];
			set_cell(&mut canvas, &mut roles, left, y, jl, CharRole::Junction);
			for x in left + 1..right {
				set_cell(
					&mut canvas,
					&mut roles,
					x,
					y,
					if use_ascii { '-' } else { '╌' },
					CharRole::Line,
				);
			}
			set_cell(&mut canvas, &mut roles, right, y, jr, CharRole::Junction);
			if !divider.is_empty() {
				let cells = to_cells(&format!("[{divider}]"));
				set_cells(
					&mut canvas,
					&mut roles,
					left + 1,
					y,
					&cells,
					CharRole::Text,
					left + 1,
					right,
				);
			}
		}
	}

	for note in note_positions {
		canvas.ensure_size(note.x + note.width + 1, note.y + note.height + 1);
		roles.ensure_size(note.x + note.width + 1, note.y + note.height + 1);
		set_cell(&mut canvas, &mut roles, note.x, note.y, tl, CharRole::Border);
		for offset in 1..note.width - 1 {
			set_cell(&mut canvas, &mut roles, note.x + offset, note.y, h, CharRole::Border);
		}
		set_cell(&mut canvas, &mut roles, note.x + note.width - 1, note.y, tr, CharRole::Border);
		for (line_index, line) in note.lines.iter().enumerate() {
			let y = note.y + 1 + line_index as i32;
			set_cell(&mut canvas, &mut roles, note.x, y, v, CharRole::Border);
			set_cell(&mut canvas, &mut roles, note.x + note.width - 1, y, v, CharRole::Border);
			let cells = to_cells(line);
			let limit = canvas.width();
			set_cells(&mut canvas, &mut roles, note.x + 2, y, &cells, CharRole::Text, 0, limit);
		}
		let bottom = note.y + note.height - 1;
		set_cell(&mut canvas, &mut roles, note.x, bottom, bl, CharRole::Border);
		for offset in 1..note.width - 1 {
			set_cell(&mut canvas, &mut roles, note.x + offset, bottom, h, CharRole::Border);
		}
		set_cell(&mut canvas, &mut roles, note.x + note.width - 1, bottom, br, CharRole::Border);
	}

	canvas.render(Some(&roles), mode, theme)
}

fn set_cell(canvas: &mut Canvas, roles: &mut RoleCanvas, x: i32, y: i32, ch: char, role: CharRole) {
	if canvas.in_bounds(x, y) {
		canvas.set(x, y, Cell::from(ch));
		roles.set(x, y, Some(role));
	}
}

fn set_cells(
	canvas: &mut Canvas,
	roles: &mut RoleCanvas,
	x_start: i32,
	y: i32,
	cells: &[Cell],
	role: CharRole,
	minimum_x: i32,
	maximum_x_exclusive: i32,
) {
	let limit = maximum_x_exclusive.min(canvas.width());
	for (index, cell) in cells.iter().enumerate() {
		if cell.is_wide_pad() {
			continue;
		}
		let x = x_start + index as i32;
		let wide = cells.get(index + 1).is_some_and(Cell::is_wide_pad);
		if x < minimum_x || x + i32::from(wide) >= limit {
			continue;
		}
		if canvas.in_bounds(x, y) {
			canvas.set(x, y, cell.clone());
			roles.set(x, y, Some(role));
			if wide {
				canvas.set(x + 1, y, Cell::WIDE_PAD);
				roles.set(x + 1, y, Some(role));
			}
		}
	}
}

fn draw_actor_box(
	canvas: &mut Canvas,
	roles: &mut RoleCanvas,
	center_x: i32,
	top_y: i32,
	label: &str,
	box_pad: i32,
	glyphs: (char, char, char, char, char, char),
) {
	let (tl, tr, bl, br, h, v) = glyphs;
	let lines: Vec<&str> = split_lines(label).collect();
	let maximum_width = max_line_width(label) as i32;
	let width = maximum_width + 2 * box_pad + 2;
	let height = lines.len() as i32 + 2;
	let left = center_x - width.div_euclid(2);
	set_cell(canvas, roles, left, top_y, tl, CharRole::Border);
	for offset in 1..width - 1 {
		set_cell(canvas, roles, left + offset, top_y, h, CharRole::Border);
	}
	set_cell(canvas, roles, left + width - 1, top_y, tr, CharRole::Border);
	for (index, line) in lines.iter().enumerate() {
		let row = top_y + 1 + index as i32;
		set_cell(canvas, roles, left, row, v, CharRole::Border);
		set_cell(canvas, roles, left + width - 1, row, v, CharRole::Border);
		let cells = to_cells(line);
		let start = left + 1 + box_pad + (maximum_width - cells.len() as i32).div_euclid(2);
		let limit = canvas.width();
		set_cells(canvas, roles, start, row, &cells, CharRole::Text, 0, limit);
	}
	let bottom = top_y + height - 1;
	set_cell(canvas, roles, left, bottom, bl, CharRole::Border);
	for offset in 1..width - 1 {
		set_cell(canvas, roles, left + offset, bottom, h, CharRole::Border);
	}
	set_cell(canvas, roles, left + width - 1, bottom, br, CharRole::Border);
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::mermaid::RenderOptions;

	#[derive(Debug)]
	struct Bounds {
		left:   usize,
		right:  usize,
		top:    usize,
		bottom: usize,
	}

	fn frame_bounds(art: &str, header: &str, use_ascii: bool) -> Bounds {
		let lines: Vec<&str> = art.lines().collect();
		let top = lines.iter().position(|line| line.contains(header)).unwrap();
		let line = lines[top];
		let left = display_width(&line[..line.find(header).unwrap()]) - 1;
		let cells = to_cells(line);
		let right = cells
			.iter()
			.rposition(|cell| *cell == if use_ascii { '+' } else { '┐' })
			.unwrap();
		assert_eq!(cells[left], Cell::from(if use_ascii { '+' } else { '┌' }), "{art}");
		let bottom = (top + 1..lines.len())
			.find(|&y| {
				let cells = to_cells(lines[y]);
				cells.get(left) == Some(&Cell::from(if use_ascii { '+' } else { '└' }))
					&& cells.get(right) == Some(&Cell::from(if use_ascii { '+' } else { '┘' }))
			})
			.unwrap();
		Bounds { left, right, top, bottom }
	}

	fn note_bounds(art: &str, text: &str) -> Bounds {
		let (top, line) = art
			.lines()
			.enumerate()
			.find(|(_, line)| line.contains(text))
			.unwrap();
		let left = display_width(&line[..line.find(text).unwrap()]) - 2;
		Bounds { left, right: left + display_width(text) + 3, top: top - 1, bottom: top + 1 }
	}

	fn assert_encloses(outer: &Bounds, inner: &Bounds, art: &str) {
		assert!(
			outer.left < inner.left
				&& outer.right > inner.right
				&& outer.top < inner.top
				&& outer.bottom > inner.bottom,
			"{outer:?} must enclose {inner:?}:\n{art}",
		);
	}

	#[test]
	fn frames_enclose_notes_and_nested_borders() {
		let source = "sequenceDiagram\nparticipant A as 收点\nparticipant B as 待办\nparticipant C \
		              as 执行\nparticipant D as 业务\nalt missing\nA->>B: save\nopt late\nA->>B: \
		              history\nNote over C,D: 不回退、不重放101对应的业务\nend\nelse ready\nC->>D: \
		              continue evaluating ordered business after the gap\nend";
		for use_ascii in [false, true] {
			let options = RenderOptions {
				use_ascii,
				color_mode: Some(ColorMode::None),
				..RenderOptions::default()
			};
			let art = crate::mermaid::render(source, &options).unwrap();
			let outer = frame_bounds(&art, "alt [missing]", use_ascii);
			let inner = frame_bounds(&art, "opt [late]", use_ascii);
			let note = note_bounds(&art, "不回退、不重放101对应的业务");
			assert_encloses(&outer, &inner, &art);
			assert_encloses(&inner, &note, &art);
			let actor_row = art.lines().nth(1).unwrap();
			for label in ["执行", "业务"] {
				let column = display_width(&actor_row[..actor_row.find(label).unwrap()])
					+ display_width(label) / 2;
				assert!(inner.left < column && column < inner.right, "{art}");
			}
		}
	}

	#[test]
	fn notes_keep_their_scope_before_messages_and_across_dividers_and_ends() {
		let source = "sequenceDiagram\nparticipant A\nparticipant B\nNote over A: before\nalt \
		              first\nNote over A: first-note\nelse second\nNote over B: \
		              second-note\nend\nopt next\nA->>B: work\nend\nNote over B: after";
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = crate::mermaid::render(source, &options).unwrap();
		let first = frame_bounds(&art, "alt [first]", false);
		let next = frame_bounds(&art, "opt [next]", false);
		let before = note_bounds(&art, "before");
		let first_note = note_bounds(&art, "first-note");
		let second_note = note_bounds(&art, "second-note");
		let after = note_bounds(&art, "after");
		let divider_y = art
			.lines()
			.position(|line| line.contains("[second]"))
			.unwrap();
		assert!(before.bottom < first.top, "{art}");
		assert_encloses(&first, &first_note, &art);
		assert!(first_note.bottom < divider_y && divider_y < second_note.top, "{art}");
		assert_encloses(&first, &second_note, &art);
		assert!(first.bottom < next.top && next.bottom < after.top, "{art}");
	}

	#[test]
	fn frames_preserve_long_labels_and_enclose_self_messages() {
		let source = "sequenceDiagram\nparticipant A\nalt long condition label\nA->>A: process the \
		              delayed message\nelse long alternative condition label\nA->>A: skip\nend";
		let options = RenderOptions { color_mode: Some(ColorMode::None), ..RenderOptions::default() };
		let art = crate::mermaid::render(source, &options).unwrap();
		let frame = frame_bounds(&art, "alt [long condition label]", false);
		let (row, line) = art
			.lines()
			.enumerate()
			.find(|(_, line)| line.contains("process the delayed message"))
			.unwrap();
		let label_right = display_width(&line[..line.find("process").unwrap()])
			+ display_width("process the delayed message")
			- 1;
		assert!(frame.top < row && row < frame.bottom && label_right < frame.right, "{art}");
		assert!(art.contains("[long alternative condition label]"), "{art}");
	}

	#[test]
	fn parses_declarations_messages_and_notes() {
		let diagram = parser::parse_sequence_diagram(
			"sequenceDiagram\nparticipant A as Alice<br>Admin\nactor B as Bob\nA->>+B: \
			 sync\nB-->>-A: async\nA-)B: open\nB--xA: cross\nNote left of A: left\nNote right of B: \
			 right\nNote over A,B: both",
		);
		assert_eq!(diagram.actors.len(), 2);
		assert_eq!(diagram.actors[0].label, "Alice\nAdmin");
		assert_eq!(diagram.actors[1].kind, ActorKind::Actor);
		assert_eq!(diagram.messages.iter().map(|m| m.arrow).collect::<Vec<_>>(), vec![
			MessageArrowKind::SolidFilled,
			MessageArrowKind::DashedFilled,
			MessageArrowKind::SolidOpen,
			MessageArrowKind::DashedCross,
		]);
		assert!(diagram.messages[0].activate);
		assert!(diagram.messages[1].deactivate);
		assert_eq!(diagram.notes.iter().map(|n| n.position).collect::<Vec<_>>(), vec![
			NotePosition::Left,
			NotePosition::Right,
			NotePosition::Over,
		]);
	}

	#[test]
	fn parses_every_arrow_operator() {
		let source = "sequenceDiagram\nA->>B: a\nA-->>B: b\nA->B: c\nA-->B: d\nA-)B: e\nA--)B: \
		              f\nA-xB: g\nA--xB: h";
		let diagram = parser::parse_sequence_diagram(source);
		assert_eq!(diagram.messages.iter().map(|m| m.arrow).collect::<Vec<_>>(), vec![
			MessageArrowKind::SolidFilled,
			MessageArrowKind::DashedFilled,
			MessageArrowKind::SolidOpen,
			MessageArrowKind::DashedOpen,
			MessageArrowKind::SolidOpen,
			MessageArrowKind::DashedOpen,
			MessageArrowKind::SolidCross,
			MessageArrowKind::DashedCross,
		]);
	}

	#[test]
	fn parses_every_block_and_divider_kind() {
		use std::fmt::Write as _;
		let mut source = String::from("sequenceDiagram\nparticipant A\nparticipant B\n");
		for keyword in ["loop", "alt", "opt", "par", "critical", "break", "rect"] {
			write!(source, "{keyword} label\nA->>B: inside\n").unwrap();
			if keyword == "alt" {
				source.push_str("else other\n");
			}
			if keyword == "par" {
				source.push_str("and other\n");
			}
			source.push_str("end\n");
		}
		let diagram = parser::parse_sequence_diagram(&source);
		assert_eq!(diagram.blocks.iter().map(|b| b.kind).collect::<Vec<_>>(), vec![
			BlockKind::Loop,
			BlockKind::Alt,
			BlockKind::Opt,
			BlockKind::Par,
			BlockKind::Critical,
			BlockKind::Break,
			BlockKind::Rect,
		]);
		assert_eq!(
			diagram
				.blocks
				.iter()
				.map(|b| b.dividers.len())
				.sum::<usize>(),
			2
		);
	}

	#[test]
	fn skips_explicit_activation_commands() {
		let diagram = parser::parse_sequence_diagram(
			"sequenceDiagram\nparticipant A\nactivate A\nA->>+A: work\ndeactivate A",
		);
		assert_eq!(diagram.actors.len(), 1);
		assert_eq!(diagram.messages.len(), 1);
		assert!(diagram.messages[0].activate);
	}
}
