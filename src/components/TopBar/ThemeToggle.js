"use client";

import { useEffect, useState } from "react";
import { currentTheme, followSystemTheme, saveTheme } from "@/lib/theme";
import styles from "./TopBar.module.css";

// Switches between light and dark mode. Follows the device's setting until
// pressed; after that the choice is remembered in this browser.
export default function ThemeToggle() {
	// The top bar only renders in the browser (after the sign-in check), so the
	// theme the head script put on <html> can be read straight away.
	const [theme, setTheme] = useState(currentTheme);

	useEffect(() => followSystemTheme(setTheme), []);

	const next = theme === "dark" ? "light" : "dark";
	const label = `Switch to ${next} mode`;

	return (
		<button
			type="button"
			data-tour="theme-toggle"
			className={styles.themeBtn}
			onClick={() => {
				saveTheme(next);
				setTheme(next);
			}}
			title={label}
			aria-label={label}>
			{theme === "dark" ? (
				// Sun: shown in dark mode, switches to light
				<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
					<circle cx="12" cy="12" r="4" />
					<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
				</svg>
			) : (
				// Moon: shown in light mode, switches to dark
				<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
					<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
				</svg>
			)}
		</button>
	);
}
