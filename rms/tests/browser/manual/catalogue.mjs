/**
 * The manual, as data.
 *
 * One entry per action a user can take. Both the recorder (`record.mjs`) and the manual
 * generator (`build.mjs`) read this file, so the written steps and the video that
 * demonstrates them cannot drift apart — a renamed control breaks the recording, and a
 * new action that is documented but never filmed shows up as a missing clip.
 */
import start from "./sections/01-start.mjs";
import shift from "./sections/02-shift.mjs";
import order from "./sections/03-order.mjs";
import pay from "./sections/04-pay.mjs";
import floor from "./sections/05-floor.mjs";
import kitchen from "./sections/06-kitchen.mjs";
import orders from "./sections/07-orders.mjs";
import offline from "./sections/08-offline.mjs";
import setup from "./sections/09-setup.mjs";
import reports from "./sections/10-reports.mjs";

export const SECTIONS = [
	start,
	shift,
	order,
	pay,
	floor,
	kitchen,
	orders,
	offline,
	setup,
	reports,
];

export const ACTIONS = SECTIONS.flatMap((s) => s.actions.map((a) => ({ ...a, section: s.id })));
