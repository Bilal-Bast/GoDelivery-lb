(() => {
	const $ = (id) => document.getElementById(id);
	const t = (v) => (window.__t ? window.__t(String(v)) : String(v));
	const locale = document.documentElement.lang === "ar" ? "ar-LB-u-nu-latn" : "en-LB";
	const pad = (n) => String(n).padStart(2, "0");
	const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	const parseDay = (key) => {
		const [y, m, d] = key.split("-").map(Number);
		return new Date(y, m - 1, d);
	};
	const escapeHtml = (s) =>
		String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const money = (n) => n.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
	const signed = (n) => (n < 0 ? "-" : "") + money(Math.abs(n));
	const tz = () => String(new Date().getTimezoneOffset());

	const BUILT_IN = { salary: "Salary", fuel: "Fuel", wifi: "Wifi", rent: "Rent", other: "Other" };
	const categoryLabel = (key, label) => (BUILT_IN[String(key).toLowerCase()] ? t(BUILT_IN[String(key).toLowerCase()]) : label || key);

	const form = $("clForm");
	const dateInput = $("clDate");
	const categorySelect = $("clCategory");
	const newCategoryField = form.querySelector(".cl-new-category");
	const newCategoryInput = $("clNewCategory");
	const nameInput = $("clName");
	const nameLabel = $("clNameLabel");
	const errorEl = $("clFormError");
	const noteEl = $("clFormNote");

	const search = $("clSearch");
	const typeFilter = $("clTypeFilter");
	const from = $("clFrom");
	const to = $("clTo");
	const groups = $("clGroups");
	const statusEl = $("clStatus");

	let timer = null;
	let seq = 0;
	let expSeq = 0;
	let reportStale = true;

	async function api(path, options = {}) {
		const res = await fetch(path, {
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			...options,
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
		return data;
	}

	// ---- Entry form ------------------------------------------------------------

	const kind = () => form.querySelector('input[name="clKind"]:checked').value;

	function syncForm() {
		const isExpense = kind() === "EXPENSE";
		form.querySelectorAll(".cl-expense-only").forEach((el) => (el.hidden = !isExpense));
		newCategoryField.hidden = !(isExpense && categorySelect.value === "__new");
		nameInput.required = !isExpense;
		nameLabel.textContent = t(isExpense ? "Name (optional)" : "Name");
		nameInput.placeholder = t(isExpense ? "e.g. employee name or note" : "Person or reason");
	}

	async function loadCategories(select) {
		try {
			const { custom } = await api("/api/cash-entries/expense-categories");
			categorySelect.querySelector("optgroup")?.remove();
			if (custom.length) {
				const group = document.createElement("optgroup");
				group.label = t("Other expenses");
				for (const name of custom) group.append(new Option(name, name));
				categorySelect.insertBefore(group, categorySelect.querySelector('option[value="__new"]'));
			}
			if (select) categorySelect.value = custom.find((c) => c.toLowerCase() === select.toLowerCase()) || select;
		} catch {
			/* the built-in types still work */
		}
		syncForm();
	}

	function resetDate() {
		const today = dayKey(new Date());
		dateInput.max = today;
		dateInput.value = today;
	}

	form.querySelectorAll('input[name="clKind"]').forEach((el) => el.addEventListener("change", syncForm));
	categorySelect.addEventListener("change", () => {
		syncForm();
		if (categorySelect.value === "__new") newCategoryInput.focus();
	});

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		errorEl.hidden = true;
		noteEl.hidden = true;
		const isExpense = kind() === "EXPENSE";
		const newCategory = newCategoryInput.value.trim();
		const category = isExpense ? (categorySelect.value === "__new" ? newCategory : categorySelect.value) : undefined;
		if (isExpense && !category) {
			errorEl.textContent = t("Type a name for the new expense type");
			errorEl.hidden = false;
			newCategoryInput.focus();
			return;
		}
		const date = dateInput.value;
		try {
			await api("/api/cash-entries", {
				method: "POST",
				body: JSON.stringify({
					kind: kind(),
					name: nameInput.value.trim(),
					category,
					method: $("clMethod").value,
					amount: Number($("clAmount").value),
					date,
					tz: tz(),
				}),
			});
			nameInput.value = "";
			$("clAmount").value = "";
			if (isExpense && categorySelect.value === "__new") {
				newCategoryInput.value = "";
				await loadCategories(category);
			}
			const today = dayKey(new Date());
			if (date !== today) {
				noteEl.textContent = `${t("Added to")} ${parseDay(date).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}`;
				noteEl.hidden = false;
			}
			// Make sure the new entry is inside the visible range.
			if ((from.value && from.value > date) || (to.value && to.value < date)) {
				from.value = to.value = date;
			}
			reportStale = true;
			load();
			if (!$("clExpensesPanel").hidden) loadReport();
			$("clAmount").focus();
		} catch (err) {
			errorEl.textContent = t(err.message);
			errorEl.hidden = false;
		}
	});

	// ---- Ledger list -----------------------------------------------------------

	async function load() {
		const mine = ++seq;
		const params = new URLSearchParams({ tz: tz() });
		if (search.value.trim()) params.set("q", search.value.trim());
		if (typeFilter.value) params.set("kind", typeFilter.value);
		if (from.value) params.set("from", from.value);
		if (to.value) params.set("to", to.value);
		try {
			const { entries } = await api(`/api/cash-entries?${params}`);
			if (mine === seq) render(entries);
		} catch (err) {
			if (mine === seq) statusEl.textContent = err.message;
		}
	}

	function typeCell(e) {
		if (e.category) {
			return `<span class="cl-out">${escapeHtml(t("Expense"))}</span> <span class="cl-chip">${escapeHtml(categoryLabel(e.category))}</span>`;
		}
		return `<span class="${e.type === "CASH_IN" ? "cl-in" : "cl-out"}">${escapeHtml(t(e.type === "CASH_IN" ? "Cash in" : "Cash out"))}</span>`;
	}

	// Backdated entries show when they were recorded instead of a time.
	function timeCell(e) {
		const occurred = new Date(e.occurredAt);
		const created = new Date(e.createdAt);
		if (dayKey(occurred) === dayKey(created)) {
			return escapeHtml(occurred.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }));
		}
		const added = created.toLocaleDateString(locale, { day: "numeric", month: "short" });
		return `<span class="cl-muted" title="${escapeHtml(created.toLocaleString(locale))}">${escapeHtml(t("Added"))} ${escapeHtml(added)}</span>`;
	}

	function render(entries) {
		let totalIn = 0;
		let totalOut = 0;
		for (const e of entries) {
			if (e.type === "CASH_IN") totalIn += e.amount;
			else totalOut += e.amount;
		}
		statusEl.innerHTML = entries.length
			? `${entries.length} ${escapeHtml(t("entries"))} · ${escapeHtml(t("Cash in"))} <b class="cl-in">${money(totalIn)}</b> · ${escapeHtml(t("Cash out"))} <b class="cl-out">${money(totalOut)}</b> · ${escapeHtml(t("Net"))} <b>${signed(totalIn - totalOut)}</b>`
			: "";
		if (!entries.length) {
			groups.innerHTML = `<p class="cl-empty">${escapeHtml(t("No entries found"))}</p>`;
			return;
		}
		const byDay = new Map();
		for (const e of entries) {
			const key = dayKey(new Date(e.occurredAt));
			if (!byDay.has(key)) byDay.set(key, []);
			byDay.get(key).push(e);
		}
		groups.innerHTML = [...byDay.keys()]
			.sort()
			.reverse()
			.map((key) => {
				const list = byDay.get(key);
				const net = { all: 0, CASH: 0, WISH: 0 };
				let expenses = 0;
				const rows = list
					.map((e) => {
						const v = e.type === "CASH_IN" ? e.amount : -e.amount;
						net.all += v;
						net[e.method] += v;
						if (e.category) expenses += e.amount;
						return `<tr>
							<td>${timeCell(e)}</td>
							<td>${e.name ? escapeHtml(e.name) : '<span class="cl-muted">—</span>'}</td>
							<td>${typeCell(e)}</td>
							<td>${escapeHtml(t(e.method === "CASH" ? "Cash" : "Whish"))}</td>
							<td class="cl-num ${v >= 0 ? "cl-in" : "cl-out"}">${signed(v)}</td>
							<td><button type="button" class="cl-del" data-id="${escapeHtml(e.id)}" aria-label="${escapeHtml(t("Delete"))}"><i class="bx bx-trash"></i></button></td>
						</tr>`;
					})
					.join("");
				const title = parseDay(key).toLocaleDateString(locale, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
				const expenseRow = expenses
					? `<tr class="cl-sub"><td colspan="4">${escapeHtml(t("Expenses"))}</td><td class="cl-num cl-out">${signed(-expenses)}</td><td></td></tr>`
					: "";
				return `<section class="cl-day"><h2>${escapeHtml(title)}</h2>
					<div class="cl-table-wrap"><table class="cl-table">
						<thead><tr><th>${t("Time")}</th><th>${t("Name")}</th><th>${t("Type")}</th><th>${t("Method")}</th><th class="cl-num">${t("Amount")}</th><th></th></tr></thead>
						<tbody>${rows}
							<tr class="cl-sub"><td colspan="4">${escapeHtml(t("Cash subtotal"))}</td><td class="cl-num">${signed(net.CASH)}</td><td></td></tr>
							<tr class="cl-sub"><td colspan="4">${escapeHtml(t("Whish subtotal"))}</td><td class="cl-num">${signed(net.WISH)}</td><td></td></tr>
							${expenseRow}
							<tr class="cl-total"><td colspan="4">${escapeHtml(t("Day total"))}</td><td class="cl-num ${net.all >= 0 ? "cl-in" : "cl-out"}">${signed(net.all)}</td><td></td></tr>
						</tbody>
					</table></div></section>`;
			})
			.join("");
	}

	groups.addEventListener("click", async (event) => {
		const btn = event.target.closest(".cl-del");
		if (!btn || !window.confirm(t("Delete this entry?"))) return;
		try {
			await api(`/api/cash-entries/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
			reportStale = true;
			load();
		} catch (err) {
			statusEl.textContent = err.message;
		}
	});

	search.addEventListener("input", () => {
		clearTimeout(timer);
		timer = setTimeout(load, 250);
	});
	[typeFilter, from, to].forEach((el) => el.addEventListener("change", load));
	$("clToday").addEventListener("click", () => {
		from.value = to.value = dayKey(new Date());
		load();
	});
	$("clClear").addEventListener("click", () => {
		search.value = from.value = to.value = typeFilter.value = "";
		load();
	});

	// ---- Expenses report -------------------------------------------------------

	const expFrom = $("clExpFrom");
	const expTo = $("clExpTo");
	const expStatus = $("clExpStatus");
	const expTotals = $("clExpTotals");
	const expTable = $("clExpTable");
	const group = () => document.querySelector('input[name="clGroup"]:checked').value;

	function periodLabel(key, g) {
		const start = parseDay(key);
		if (g === "month") return start.toLocaleDateString(locale, { month: "long", year: "numeric" });
		if (g === "week") {
			const end = new Date(start);
			end.setDate(end.getDate() + 6);
			const a = start.toLocaleDateString(locale, { day: "numeric", month: "short" });
			const b = end.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
			return `${a} – ${b}`;
		}
		return start.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
	}

	async function loadReport() {
		const mine = ++expSeq;
		reportStale = false;
		const params = new URLSearchParams({ group: group(), tz: tz() });
		if (expFrom.value) params.set("from", expFrom.value);
		if (expTo.value) params.set("to", expTo.value);
		expStatus.textContent = t("Loading...");
		try {
			const report = await api(`/api/cash-entries/expenses/summary?${params}`);
			if (mine === expSeq) renderReport(report);
		} catch (err) {
			if (mine === expSeq) expStatus.textContent = err.message;
		}
	}

	function renderReport(report) {
		const g = report.group;
		expStatus.textContent = `${parseDay(report.from).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" })} – ${parseDay(report.to).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" })}`;
		const used = report.categories.filter((c) => c.total > 0);

		expTotals.innerHTML = `<div class="cl-stat cl-stat-main"><span>${escapeHtml(t("Total expenses"))}</span><b>${money(report.total)}</b></div>${used
			.map((c) => `<div class="cl-stat"><span>${escapeHtml(categoryLabel(c.key, c.label))}</span><b>${money(c.total)}</b></div>`)
			.join("")}`;

		if (!used.length) {
			expTable.innerHTML = `<p class="cl-empty">${escapeHtml(t("No expenses in this period"))}</p>`;
			return;
		}
		const max = Math.max(...report.periods.map((p) => p.total), 1);
		const head = `<tr><th>${escapeHtml(t(g === "month" ? "Month" : g === "week" ? "Week" : "Day"))}</th>${used
			.map((c) => `<th class="cl-num">${escapeHtml(categoryLabel(c.key, c.label))}</th>`)
			.join("")}<th class="cl-num">${escapeHtml(t("Total"))}</th></tr>`;
		const rows = report.periods
			.map((p) => {
				const cells = used.map((c) => `<td class="cl-num">${p.byCategory[c.key] ? money(p.byCategory[c.key]) : '<span class="cl-muted">—</span>'}</td>`).join("");
				const width = Math.round((p.total / max) * 100);
				return `<tr class="${p.total ? "" : "cl-zero"}"><td>${escapeHtml(periodLabel(p.key, g))}</td>${cells}<td class="cl-num cl-bar-cell"><span class="cl-bar" style="width:${width}%"></span><b>${p.total ? money(p.total) : "—"}</b></td></tr>`;
			})
			.join("");
		const foot = `<tr class="cl-total"><td>${escapeHtml(t("Total"))}</td>${used.map((c) => `<td class="cl-num">${money(c.total)}</td>`).join("")}<td class="cl-num">${money(report.total)}</td></tr>`;
		expTable.innerHTML = `<section class="cl-day"><div class="cl-table-wrap"><table class="cl-table cl-exp-table"><thead>${head}</thead><tbody>${rows}${foot}</tbody></table></div></section>`;
	}

	document.querySelectorAll('input[name="clGroup"]').forEach((el) =>
		el.addEventListener("change", () => {
			// Each grouping has its own default window.
			expFrom.value = expTo.value = "";
			loadReport();
		}),
	);
	[expFrom, expTo].forEach((el) => el.addEventListener("change", loadReport));
	$("clExpReset").addEventListener("click", () => {
		expFrom.value = expTo.value = "";
		loadReport();
	});

	// ---- Tabs ------------------------------------------------------------------

	function showTab(name) {
		const expenses = name === "expenses";
		$("clLedgerPanel").hidden = expenses;
		$("clExpensesPanel").hidden = !expenses;
		$("clTabLedger").setAttribute("aria-selected", String(!expenses));
		$("clTabExpenses").setAttribute("aria-selected", String(expenses));
		if (expenses && reportStale) loadReport();
	}
	$("clTabLedger").addEventListener("click", () => showTab("ledger"));
	$("clTabExpenses").addEventListener("click", () => showTab("expenses"));

	resetDate();
	syncForm();
	loadCategories();
	from.value = to.value = dayKey(new Date());
	load();
})();
