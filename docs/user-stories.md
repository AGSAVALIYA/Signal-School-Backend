# User stories

Status: ✅ implemented and covered by automated tests (API tests in `tests/`, browser tests in the web app's `e2e/`).
🟡 implemented, manual check only. ⏭ not in v1 (see "Later" at the end).

## Personas

| Persona | Who | Device & skills | What matters most |
|---|---|---|---|
| **Sunita — class teacher** | Teaches Std 1 A, first-generation smartphone user | Cheap Android phone, mobile data that drops; reads Marathi best | Take attendance in under a minute, never lose it, no English jargon |
| **Rahul — subject teacher** | Teaches Maths in two classes | Phone | See his subjects, tick topics taught |
| **Meena — office clerk** | Admissions, records, certificates | Office desktop + phone | Add/import children quickly, print certificates, know which children stay away |
| **Principal / admin** | Runs one school | Laptop + phone | Today's status at a glance, set up classes and teachers, start the new year |
| **Trust owner** | Runs several schools for the NGO | Laptop | Compare schools, add a school, control who has owner rights |

## Getting in

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-01 | As a teacher I log in with my **mobile number or email** | Wrong details give one clear message (no hint which part was wrong); 10 wrong tries lock the account for 15 minutes | ✅ |
| US-02 | As a new teacher I **log in with one tap** and choose my own password | The link in the office's message opens the app with number and temporary password filled in; it works once; the new password (min 8 characters) is typed one time, in plain sight | ✅ |
| US-03 | As a teacher I **choose my language** on the login screen | English / हिंदी / मराठी / ગુજરાતી buttons in their own script; choice remembered on the device and in my profile | ✅ |
| US-04 | As a teacher I **stay logged in** on my own phone | Sessions renew silently for 30 days; a stolen, replayed renewal token ends all my sessions | ✅ |
| US-05 | As an admin I **reset a teacher's password** and hand it over | One-time readable password (no 0/O, 1/l), "copy message" button | ✅ |
| US-06 | As anyone on a **shared phone** I log out and leave no children's data behind | Logout clears offline copies; warns if attendance is still waiting to upload | ✅ |

## Daily teaching

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-10 | As a teacher my **home screen shows today's classes** | The class whose attendance is missing comes first, on a card with the number of children and the one big button of the screen; afterwards the card is green with a tick and says "16 of 17 came"; children and class diary are two tiles below, then the topics taught; holidays and weekly offs are shown | ✅ |
| US-11 | As a teacher I **take attendance in a few taps** | Everyone starts Present; each child has P / A / L buttons, so any status is one tap; one big Save; colour **and** letter for each status | ✅ |
| US-12 | As a teacher I take attendance **without internet** | Saved on the phone, uploaded automatically later; the newest mark wins; a class whose sheet was not opened yet that day appears with its last list of children; refused uploads (e.g. date locked) are shown, never silently lost | ✅ |
| US-13 | As a teacher I **correct attendance** for recent days | Allowed for N days (school setting, default 7); older dates locked for teachers, open for admins | ✅ |
| US-13b | As a teacher I see **which days I forgot** | Today shows earlier school days without attendance that can still be filled in; the date on the sheet opens the month of the class: how many came on each day, forgotten days and holidays marked; one tap opens a day | ✅ |
| US-14 | As a teacher I am **warned before losing unsaved marks** | Leaving the page with changes asks first; screen says changes are not saved yet | ✅ |
| US-15 | As a teacher I write a **diary note with a photo** for the class or one child | Photo compressed on the phone (~200 KB); class notes appear in each present child's diary | ✅ |
| US-16 | As a teacher I **tick the topics I taught** | The plan is by month: this month's topics of my subjects, one tap each; several classes taught together in one line, single ones with a small button; the year at a glance shows done and open months; date; untick only my own (admins any) | ✅ |
| US-16b | As a principal I **plan the year by month** | Topics per month, typed or pasted one per line; changed once for all classes that share the plan; taught topics are locked; a new class takes over subjects and plan of another | ✅ |
| US-16c | As a principal I see **how far every class is** | One line per class: this month, what is open from earlier months, the year. Months before the first child came do not count as open | ✅ |
| US-17 | As a teacher I **enter marks** for my subjects only | Only my subjects listed; grade or marks/max; marks above maximum blocked | ✅ |

## Children's records

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-20 | As a clerk I **admit a child with only a name and class** | GR number auto-assigned (school prefix); everything else optional under "More details"; saved again after a lost connection, the child is still added once | ✅ |
| US-20a | As a clerk I **admit a child for next year** | Offered as soon as the next year is prepared; the child is in its class from the first day, and its page says so | ✅ |
| US-20b | As a clerk I am **warned before admitting a child twice** | A name that sounds the same (Deepak, Dipak) or the same guardian phone → "Is this the same child?" with a link to the existing record (re-admit keeps history); after a look at it the typed form is still there; children who only share a surname are not listed | ✅ |
| US-20c | As the office I note **who the guardian is to the child** | Father, mother, grandmother, uncle … from a list, so every language shows its own word | ✅ |
| US-21 | As a clerk I admit a child **without a birth certificate** | "Date of birth unknown" + approximate age stored as estimated birth year | ✅ |
| US-22 | As a clerk I **import a class list from Excel/CSV** | Template download; rows with problems first, with the reason; only good rows imported; impossible dates (31/02) rejected; after a lost connection the import goes on without adding anybody twice | ✅ |
| US-23 | As anyone I **find a child** by name, GR number or guardian phone | Search as I type; filter by class/status; "show more" paging | ✅ |
| US-24 | As a clerk I **mark a child as left** with reason and the school they joined | Never deleted; history kept; can be re-admitted later | ✅ |
| US-25 | As a clerk I **print a school leaving certificate** | Printable A4 portrait in the selected language with last class, attendance, dates, destination school | ✅ |
| US-26 | As a teacher I record **health camp check-ups** | Height, weight, notes, "needs a doctor again"; growth history per child | ✅ |
| US-26b | As a teacher I add **photos and PDFs to a check-up** | Prescription or report: camera, gallery or PDF, up to 6; opened by a tap; deleted by whoever wrote the check-up or a principal | ✅ |
| US-27 | As a principal I see **which children need a doctor** | **Today** counts children whose latest check-up asks for a follow-up; **Health follow-ups** lists them, longest waiting first | ✅ |
| US-28 | As a clerk I **export the student list** to Excel | The children the list shows (class, search, status), ordered by class level, roll number | ✅ |
| US-29 | As anyone I see a child's **history across years** | Class, attendance %, results per year; open any past year | ✅ |
| US-29a | As a teacher I see **how a child is doing** the moment I open it | Tab **Studies**: this month's calendar, the year's attendance, one line per subject with the result of every term, the report card of the latest term | ✅ |
| US-29b | As a teacher I see **which days a child came** | Calendar with each day's mark (late too), holidays greyed, "Came 16 of 18 days"; a tapped day says more and leads to that day's attendance | ✅ |

## Books

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-35 | As a teacher I **read the textbooks** of my class on my phone | Books of the class's level and those for every class; pages in three sizes, so that a slow phone loads little; what was opened stays on the phone | ✅ |
| US-35b | As a teacher I get **from a topic to its page** | The contents of a book name the topics of the plan that a page explains, for the subjects it is for | ✅ |
| US-36 | As a principal I **add a book** | Page by page, going on where it stopped; everybody sees it when all pages are there. For all schools of the trust: the owner | ✅ |

## Children who stay away

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-30 | As the office I see **today's absent children** | By class, with picture; a tap opens the child | ✅ |
| US-32 | As a principal I see **children who often miss school** | Below 75% in the last 30 days (min. 5 marked days) | ✅ |
| US-33 | As a principal I see **children absent several days in a row** | Absent on each of the latest 3+ marked school days (holidays don't break a streak) | ✅ |

## Running the school

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-40 | As a principal I see a **setup checklist** on a new school | Year → class levels → classes → subjects → teachers → students; the next step stands on top with the button **Do this** | ✅ |
| US-41 | As a principal I see **today at a glance** | A greeting that says what is still missing; the school in six numbers (came, absent, classes without attendance, children, doctor, topics taught), each opens its page; then one line per class: waiting ones first with the teacher to ask, the others with a green/orange/red bar and "16 of 17"; then 2-week trend, follow-ups, birthdays, topics taught | ✅ |
| US-41b | As a principal I see **which classes forgot attendance** | Today counts them; Attendance lists class, dates and teacher | ✅ |
| US-42 | As an admin I **set up classes, subjects and class teachers** | Class levels ordered (Balwadi, Std 1, …) everywhere; every class has its own page for teacher and subjects, classes without a class teacher or subjects are marked, also on Today; deleting a class with children is refused | ✅ |
| US-43 | As an admin I **add staff** with a role (teacher / clerk / admin; owner only by owners) | Teacher in two schools of the same trust is linked, not duplicated; their login can then be changed only by an owner or the admin of all their schools | ✅ |
| US-43b | As an admin I add **somebody without a phone or email** | A login name (`rekha.patil`) works like a phone number at the login | ✅ |
| US-43c | As an admin I list **staff who do not teach** (cook, driver, helper) | In the list of staff with name, phone if known; no login, no password, not offered as class teacher | ✅ |
| US-44 | As an admin I **assign teachers** to classes and subjects per year | One class teacher per class; teachers can only write to their own classes | ✅ |
| US-45 | As an admin I mark **holidays and weekly offs** | A vacation is entered with first and last day and deleted as one; excluded from attendance %, also when attendance had been taken (the app says so); shown on Today and attendance sheet; the calendar of a closed year cannot change | ✅ |
| US-46 | As an admin I see, print and download the **attendance register** for the time I choose | A day, a week, a month or any dates of the year; one class (children × days, totals, % below 75 highlighted) or all classes (one line each); Excel of one class or the whole school; a month of a class prints on one A4 page | ✅ |
| US-46b | As anyone I **search for anything** from every page | Children, staff, classes, subjects, topics, holidays, pages, tabs and settings; only what I may see; the place opens and is marked for a moment; a name with a word ("asha health") opens that tab | ✅ |
| US-46c | As the office I read **lists as tables** on a computer | Header in sight, lines between rows and columns, children ordered by name, class or GR number, a click on a row opens it; rows on a phone | ✅ |
| US-47 | As a principal I print **report cards** | One page per child, for a term or the whole year (terms side by side), with total, attendance and signatures, A4 portrait; **a whole class in one go** | ✅ |
| US-47a | As a teacher I fill in **the school's own card** (गुणपत्रिका) and print it exactly as the school designed it | Marks → Report card, for Nursery to Std 10 (five designs): अ, ब, क for every line and term, empty lines filled with one tap or like last term, then the next child; name, photo, attendance, weight and height come by themselves; six A4 pages per child, one child or the whole class | ✅ |
| US-47c | As a trust owner I decide **what each role may do** and add **roles of my own** | Teachers & staff → Roles and permissions: ticks for principal, office and teacher with a way back to the usual ones; own roles for the own classes or the whole school; it counts at once in all schools; the owner cannot be locked out | ✅ |
| US-47d | As a trust owner I give a role its **name in every language** | One button opens the boxes and fills in suggestions; nothing is saved before Save; without internet they are typed; usual titles are right without asking a service | ✅ |
| US-47e | As the office I keep a child's **whole Aadhaar number** for government forms | 12 digits, checked for typing mistakes and for another child with the same number; hidden as XXXX XXXX 1234, **Show** for those who may; every look is in the activity log; encrypted in the database | ✅ |
| US-47f | As a teacher or the office I keep a child's **documents** | Photo or PDF with its kind; no links in lists; Aadhaar cards open for the office only; opening is in the activity log | ✅ |
| US-47g | As a user I see each child's **name in my language** | Suggested on the phone without sending it anywhere, corrected before saving; lists, search, registers; the printed card in Marathi | ✅ |
| US-47h | As the office I change a child on their page, **without a window** | All fields stand there, also empty ones; Save comes up with a change; leaving asks first; a taken GR number says whose it is | ✅ |
| US-47i | As a teacher I write a **comment beside a grade** on the printed card | One per line and term; made smaller until it fits its box on paper | ✅ |
| US-47j | As a teacher or principal I see **the whole year of a child on one report** | Marks → Report card → अंतिम: averages per section and term, attendance, health, marks, behaviour, remarks and every line; print for a child or a class | ✅ |
| US-47b | As a teacher or principal I see the **results of a class** | Children × subjects with total, percent and attendance; missing marks in orange with the way to them; all classes in one table with the teacher to ask; print on one page, Excel | ✅ |
| US-47c | As a teacher or clerk I give **roll numbers to a whole class** | Only children without one, or everybody anew by name, girls or boys first; a new child gets the next number; a new year numbers its classes by itself | ✅ |
| US-48 | As an admin I see an **activity log** | Who did what and when, with dates, numbers and reasons in the reader's language (2-year retention); filter by person and kind of change; page through history | ✅ |

## New academic year

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-50 | As an admin I **prepare the new year with a wizard** | 4 steps: suggested name/dates; classes; children (move up / stay / left / completed) with attendance and result of each; check. Subjects, syllabus (without ticks) and teachers are taken over unless switched off; one transaction; safe to click twice; can be discarded and done again until it begins | ✅ |
| US-50b | As an admin I need **no button to switch the year** | The prepared year starts by itself on its first day and the old one closes; between two years the app says so and asks nobody for attendance; from 45 days before the end Today reminds the principal, after it a big button does | ✅ |
| US-50c | As an admin I **place the children who have no class** in the new year | Who came late moves up alone when the next class is clear; the others are counted on Today and placed child by child, in as many rounds as needed | ✅ |
| US-50d | As a teacher I enter **last year's marks in the first weeks** of the new one | The old year stays open for 30 days; Marks has a line that leads there | ✅ |
| US-51 | As anyone I **look at a past year** read-only | Opened under Academic years or on a child's Past years tab, not from a box on every screen; a line on every screen says which year is open and leads back; starting the app anew starts in the current year; writes refused by the server | ✅ |
| US-52 | As an admin I **unlock a closed year** briefly to fix a mistake | 5–240 minutes, reason required, logged | ✅ |
| US-53 | As an admin I **promote late joiners** after the wizard ran | Per-child promotion endpoint | ✅ |

## Trust (several schools)

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| US-60 | As an owner I **compare my schools** | Students, teachers, 30-day attendance %, syllabus % per school; open, add, close and reopen schools | ✅ |
| US-61 | As an owner I **add a school** and switch between schools | Every owner gets access to the new school; data never mixes between schools or trusts | ✅ |
| US-63 | As a teacher I **show what we did** when I mark a topic as done | One to three photos are needed, for one or all classes at once; sent while I write, again with a tap when one fails; all my work with photos under Me | ✅ |
| US-64 | As a principal I **judge the work of each teacher** | Report by day, week, month: numbers, every activity with photos, stars and remarks (never seen by teachers), a monthly review on points that the trust chooses, PDF with photos, Excel | ✅ |
| US-62 | As a principal I **see when each teacher came and went** | Attendance machine sends punches by itself; in, out, in between and hours per day, week, month or person; print and Excel; people of the machine are linked with the staff once, also for old punches; apart from the children's attendance | ✅ |

## Quality stories (apply to every screen)

| ID | Story | Acceptance criteria | Status |
|---|---|---|---|
| UQ-1 | Works on a 360 px wide phone | No sideways page scroll; touch targets ≥ 44 px; bottom tab bar for teachers | ✅ (e2e) |
| UQ-2 | Every word on screen is translated | Lint forbids literal text in JSX; tests fail if a language misses a key or placeholder | ✅ |
| UQ-3 | Errors are understandable | Server returns codes; app shows a translated sentence and keeps the user's input | ✅ |
| UQ-4 | A crash never shows a blank page | Friendly message with Reload; after a new deploy the page reloads itself once | ✅ |
| UQ-5 | Fast on slow networks | Code split per screen, photos compressed before upload, offline app shell (PWA), gzip, small thumbnails in lists (not full photos), a 50-child list under 3 KB, common screens answered from cache ([performance](performance.md)) | ✅ |
| UQ-6 | Children's data is private | See [security](security.md) | ✅ |
| UQ-7 | Readable for weak eyesight | Me → Text size: Normal / Large / Extra large; screens still fit a 360 px phone at 130% | ✅ (e2e) |
| UQ-9 | Usable with a screen reader and keyboard | Automated WCAG 2.1 AA scan of every screen reports no violations | ✅ (e2e) |
| UQ-10 | The app is on my phone like any other app, always the newest version | One-tap **Install** (Today, Me); no app store; new versions take over when the app is opened or after a break, never over unsaved work | ✅ (e2e, unit) |
| UQ-11 | I always see where I went and that my tap was heard | A tapped button opens into its page or dialog and Back folds it up; springy, still after half a second, never delays a tap, smooth on a cheap phone, off with "remove animations" | ✅ (e2e) |
| UQ-12 | One look tells me what to do | Material 3 Expressive: big words, one coloured card for what to do now or how it went, joined white rows on a pale page; shapes hold a number, a tick or a step; whole words; what waits is amber and comes first; red only for absent and mistakes; help texts behind "?" | ✅ |
| UQ-8 | Indian names display correctly | Avatar initials keep Devanagari/Gujarati syllables whole | ✅ (unit) |

## Later (not in v1)

- Leave of the staff (asking for it, days that are left).
- Learning-level assessments (e.g. reading level: letter / word / paragraph / story) tracked per term.
- ID cards with photo and QR code.
