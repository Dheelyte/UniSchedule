<!-- page-roles: SUPER_ADMIN -->
# Import a timetable (Beta)

**Where:** "Import" or "Copy semester" on the lecture or exam timetable (`/timetable/import`). **Who:** Super Admin, on the current semester while the timetable is a draft.

Bring a timetable in from a file, or copy one from an earlier semester. Nothing is saved until you've checked a preview and confirmed.

<a id="imp-source"></a>
## From a file or from an earlier semester

Choose where the timetable comes from. This can't be changed once a preview is showing; use **Start over**.

<a id="imp-back"></a>
## Back to timetable

Leave without importing.

<a id="imp-type"></a>
## Timetable

Lectures or exams.

<a id="imp-faculty"></a>
## Faculty

The faculty the timetable belongs to. When copying a semester you can choose **All faculties**.

<a id="imp-file"></a>
## The file

An Excel (`.xlsx`), Word (`.docx`) or PDF file, up to the size shown. PDFs must have selectable text; a scanned image can't be read. For an Excel file with several sheets, you choose the sheet in the preview.

Cells with several courses can be written the usual short ways: "FBA 410/414" is FBA 410 and FBA 414, and "FIN/FIN-CM 313" is FIN 313 and FIN-CM 313.

<a id="imp-copy-from"></a>
## Copy from

The earlier semester to copy, with how many lectures or exams it has. Its courses, days, times and rooms are copied and checked against this semester.

<a id="imp-place-all"></a>
## Place in every faculty

General studies only. For lectures: put each session in every faculty's timetable. For exams: put each paper in the faculties its row names.

<a id="imp-mode"></a>
## If the faculty already has a timetable

- **Replace it:** the faculty's current timetable is removed first.
- **Add to it:** what's there is kept and the new items are added.

<a id="imp-read"></a>
## Read file / Preview copy

Reads the file or the earlier semester and shows a preview:

- **Summary:** how many sessions were found, and which will be added.
- **Notes about the sheet:** for example, a day headed with a number that doesn't follow on ("DAY 11" after "DAY 16"). Days are placed by their dates and order, so the import still works, but it's worth fixing the sheet.
- **Already in this timetable** (when adding): courses in the file that the faculty's timetable already has, with their current times and the file's. Adding keeps the current ones, and a session that repeats one is left out. **Replace it instead** switches to replacing the timetable.
- **Before importing:** anything that didn't match is asked about:
  - **Course codes** that aren't in this programme. Pick the right course, **Create this course** (give its title, department, level and semester, and it's added to Courses and used here), or leave it out. Suggestions from the same department come first; ones marked **other department** are a different course, so only pick one if you're sure.
  - **Faculty names** and **venues** (pick a room, or "No room").
  - For exams with no year or start date, you're asked for those.
- **Venues matched automatically:** check these. If the file has more than one venue column, choose the right one.
- **Sessions:** every session that will be created, filterable by status.
- **Cells with no course code:** text that couldn't be read as a course, so you can check nothing was missed. You can choose to skip sessions that land on blocked time.

**Import** saves it once everything is answered. The result says how many sessions were added, and lists every session that was left out and why (for example a clash or blocked time), so nothing goes missing unnoticed.

<a id="imp-history"></a>
## Past imports

Every earlier import for this timetable: when, faculty, file, number of sessions and who did it.

- **Revert** undoes an import, removing what it added.
- **Approve** confirms an import is correct. An approved import can no longer be reverted.
