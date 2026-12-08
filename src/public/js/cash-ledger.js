(() => {
	const $ = (id) => document.getElementById(id);
	const t = (v) => (window.__t ? window.__t(String(v)) : String(v));
	const locale = document.documentElement.lang === "ar" ? "ar-LB-u-nu-latn" : "en-LB";
	const pad = (n) => String(n).padStart(2, "0");
	const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	const escapeHtml = (s) =>
		String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const money = (n) => n.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
	const signed = (n) => (n < 0 ? "-" : "") + money(Math.abs(n));

	const form = $("clForm");
	const search = $("clSearch");
	const from = $("clFrom");
	const to = $("clTo");
	const groups = $("clGroups");
	const statusEl = $("clStatus");
	const errorEl = $("clFormError");

	let timer = null;
	let seq = 0;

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

	async function load() {
		const mine = ++seq;
		const params = new URLSearchParams({ tz: String(new Date().getTimezoneOffset()) });
		if (search.value.trim()) params.set("q", search.value.trim());
		if (from.value) params.set("from", from.value);
		if (to.value) params.set("to", to.value);
		try {
			const { entries } = await api(`/api/cash-entries?${params}`);
			if (mine === seq) render(entries);
		} catch (err) {
			if (mine === seq) statusEl.textContent = err.message;
		}
	}

	function render(entries) {
		statusEl.textContent = `${entries.length} ${t("entries")}`;
		if (!entries.length) {
			groups.innerHTML = `<p class="cl-empty">${escapeHtml(t("No entries found"))}</p>`;
			return;
		}
		const byDay = new Map();
		for (const e of entries) {
			const key = dayKey(new Date(e.createdAt));
			if (!byDay.has(key)) byDay.set(key, []);
			byDay.get(key).push(e);
		}
		groups.innerHTML = [...byDay.keys()]
			.sort()
			.reverse()
			.map((key) => {
				const list = byDay.get(key);
				const net = { all: 0, CASH: 0, WISH: 0 };
				const rows = list
					.map((e) => {
						const v = e.type === "CASH_IN" ? e.amount : -e.amount;
						net.all += v;
						net[e.method] += v;
						const time = new Date(e.createdAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
						return `<tr>
							<td>${escapeHtml(time)}</td>
							<td>${escapeHtml(e.name)}</td>
							<td class="${e.type === "CASH_IN" ? "cl-in" : "cl-out"}">${escapeHtml(t(e.type === "CASH_IN" ? "Cash in" : "Cash out"))}</td>
							<td>${escapeHtml(t(e.method === "CASH" ? "Cash" : "Whish"))}</td>
							<td class="cl-num ${v >= 0 ? "cl-in" : "cl-out"}">${signed(v)}</td>
							<td><button type="button" class="cl-del" data-id="${escapeHtml(e.id)}" aria-label="${escapeHtml(t("Delete"))}"><i class="bx bx-trash"></i></button></td>
						</tr>`;
					})
					.join("");
				const [y, m, d] = key.split("-").map(Number);
				const title = new Date(y, m - 1, d).toLocaleDateString(locale, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
				return `<section class="cl-day"><h2>${escapeHtml(title)}</h2>
					<div class="cl-table-wrap"><table class="cl-table">
						<thead><tr><th>${t("Time")}</th><th>${t("Name")}</th><th>${t("Type")}</th><th>${t("Method")}</th><th class="cl-num">${t("Amount")}</th><th></th></tr></thead>
						<tbody>${rows}
							<tr class="cl-sub"><td colspan="4">${escapeHtml(t("Cash subtotal"))}</td><td class="cl-num">${signed(net.CASH)}</td><td></td></tr>
							<tr class="cl-sub"><td colspan="4">${escapeHtml(t("Whish subtotal"))}</td><td class="cl-num">${signed(net.WISH)}</td><td></td></tr>
							<tr class="cl-total"><td colspan="4">${escapeHtml(t("Day total"))}</td><td class="cl-num ${net.all >= 0 ? "cl-in" : "cl-out"}">${signed(net.all)}</td><td></td></tr>
						</tbody>
					</table></div></section>`;
			})
			.join("");
	}

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		errorEl.hidden = true;
		try {
			await api("/api/cash-entries", {
				method: "POST",
				body: JSON.stringify({
					name: $("clName").value.trim(),
					type: form.querySelector('input[name="clType"]:checked').value,
					method: $("clMethod").value,
					amount: Number($("clAmount").value),
				}),
			});
			$("clName").value = "";
			$("clAmount").value = "";
			$("clName").focus();
			// Make sure the new entry (today) is inside the visible range.
			const today = dayKey(new Date());
			if ((from.value && from.value > today) || (to.value && to.value < today)) {
				from.value = to.value = today;
			}
			load();
		} catch (err) {
			errorEl.textContent = err.message;
			errorEl.hidden = false;
		}
	});

	groups.addEventListener("click", async (event) => {
		const btn = event.target.closest(".cl-del");
		if (!btn || !window.confirm(t("Delete this entry?"))) return;
		try {
			await api(`/api/cash-entries/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
			load();
		} catch (err) {
			statusEl.textContent = err.message;
		}
	});

	search.addEventListener("input", () => {
		clearTimeout(timer);
		timer = setTimeout(load, 250);
	});
	[from, to].forEach((el) => el.addEventListener("change", load));
	$("clToday").addEventListener("click", () => {
		from.value = to.value = dayKey(new Date());
		load();
	});
	$("clClear").addEventListener("click", () => {
		search.value = from.value = to.value = "";
		load();
	});

	from.value = to.value = dayKey(new Date());
	load();
})();
