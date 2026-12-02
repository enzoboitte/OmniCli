// SPDX-License-Identifier: Apache-2.0

//! Mouse selection of the conversation rows drawn in the inline viewport. The
//! selection is kept in screen cells: the frame highlights it and records its text,
//! which Ctrl+C copies.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Color;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChatSelection {
    /// Screen cell where the drag started, as (column, row).
    pub anchor: (u16, u16),
    pub cursor: (u16, u16),
    pub dragging: bool,
    /// The selected text of the last drawn frame.
    pub text: String,
}

impl ChatSelection {
    #[must_use]
    pub fn start(column: u16, row: u16) -> Self {
        Self { anchor: (column, row), cursor: (column, row), dragging: true, text: String::new() }
    }

    fn ordered(&self) -> ((u16, u16), (u16, u16)) {
        let key = |(column, row): (u16, u16)| (row, column);
        if key(self.anchor) <= key(self.cursor) {
            (self.anchor, self.cursor)
        } else {
            (self.cursor, self.anchor)
        }
    }

    /// Highlights the selected cells of `area` and records their text.
    pub fn apply(&mut self, buffer: &mut Buffer, area: Rect) {
        self.text.clear();
        if area.is_empty() || self.anchor == self.cursor {
            return;
        }
        let ((start_col, start_row), (end_col, end_row)) = self.ordered();
        let bottom = area.bottom().saturating_sub(1);
        let right = area.right().saturating_sub(1);
        // A drag that leaves the conversation keeps selecting to its edge.
        let (start_col, start_row) =
            if start_row < area.top() { (area.left(), area.top()) } else { (start_col, start_row) };
        let (end_col, end_row) =
            if end_row > bottom { (right, bottom) } else { (end_col, end_row) };
        let mut lines = Vec::new();
        for row in start_row.max(area.top())..=end_row.min(bottom) {
            let first = if row == start_row { start_col.max(area.left()) } else { area.left() };
            let last = if row == end_row { end_col.min(right) } else { right };
            let mut line = String::new();
            for column in first..=last {
                if let Some(cell) = buffer.cell_mut((column, row)) {
                    line.push_str(cell.symbol());
                    cell.set_fg(Color::White).set_bg(Color::Rgb(38, 79, 120));
                }
            }
            lines.push(line.trim_end().to_owned());
        }
        lines.join("\n").trim_matches('\n').clone_into(&mut self.text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::text::Line;
    use ratatui::widgets::{Paragraph, Widget};

    #[test]
    fn a_drag_selects_text_across_rows_in_either_direction() {
        let area = Rect::new(0, 5, 10, 3);
        let mut buffer = Buffer::empty(area);
        Paragraph::new(vec![Line::from("hello"), Line::from("big world"), Line::from("end")])
            .render(area, &mut buffer);
        let mut selection = ChatSelection::start(2, 7);
        selection.cursor = (1, 5);
        selection.apply(&mut buffer, area);
        assert_eq!(selection.text, "ello\nbig world\nend");
        assert_eq!(buffer[(4, 6)].bg, Color::Rgb(38, 79, 120));
        assert_ne!(buffer[(0, 5)].bg, Color::Rgb(38, 79, 120));

        let mut below = ChatSelection::start(4, 6);
        below.cursor = (0, 20);
        below.apply(&mut Buffer::empty(area), area);
        let mut fresh = Buffer::empty(area);
        Paragraph::new(vec![Line::from("hello"), Line::from("big world"), Line::from("end")])
            .render(area, &mut fresh);
        below.apply(&mut fresh, area);
        assert_eq!(below.text, "world\nend");
    }
}
