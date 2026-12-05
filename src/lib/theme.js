// Light / dark mode.
//
// The theme is a `data-theme` attribute on <html> ("light" or "dark") that
// globals.css keys its colour tokens on. Defaults to light; the toggle's choice
// is saved in this browser.

export const THEME_KEY = "unischedule.theme";

// Runs inline in <head> (see app/layout.js) so the right theme is on <html>
// before the first paint, with no flash of the wrong one.
export const themeInitScript = `try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});if(t!=='dark')t='light';document.documentElement.setAttribute('data-theme',t)}catch(e){}`;

export function currentTheme() {
	if (typeof document === "undefined") return "light";
	return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

// Puts `theme` on <html> in one step. Transitions are off while the new
// colours are applied, then back on from the next frame, so nothing fades.
export function applyTheme(theme) {
	const root = document.documentElement;
	if (root.getAttribute("data-theme") === theme) return;
	root.setAttribute("data-theme-switching", "");
	root.setAttribute("data-theme", theme);
	// Apply the new styles now, while transitions are still off.
	void window.getComputedStyle(root).color;
	window.requestAnimationFrame(() => root.removeAttribute("data-theme-switching"));
}

// Applies `theme` and remembers it as this browser's choice.
export function saveTheme(theme) {
	applyTheme(theme);
	try {
		localStorage.setItem(THEME_KEY, theme);
	} catch {
		// Private windows can refuse storage; the theme still applies for now.
	}
}
