import { useEffect, useRef, useState } from "react";
import { go } from "./Account";
import { type Account, clearSession, type DoctorDetails, getAccount, getDetails, SignInRequiredError, signOut } from "./api";
import { Arrow } from "./landing/Hero";
import { STORE_ID } from "./landing/config";
import Logo from "./landing/Logo";
import { deleteForm, filledPdf, listForms, openVault, type SavedForm, type Vault } from "./savedForms";
import "./myforms.css";

/**
 * /my-forms: every form the doctor has worked on. The ones left halfway come
 * first, each a click from where it was left, then the finished ones, to
 * download again or open. A form stays until it is deleted here.
 *
 * This is the signed-in home: "/" leads here too (App.tsx). /account is the
 * same page with the account summary open.
 */
export default function MyForms({ accountOpen = false }: { accountOpen?: boolean }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [vault, setVault] = useState<Vault | null>(null);
  const [forms, setForms] = useState<SavedForm[] | null>(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const who = await getAccount();
      if (!live) return;
      if (!who) return go("/signin");
      setAccount(who);
      if (!who.saves_forms) return;
      const key = await openVault();
      const found = await listForms(key);
      if (!live) return;
      setVault(key);
      setForms(found);
    })().catch((e) => {
      if (!live) return;
      if (e instanceof SignInRequiredError) {
        // Dropped first: with a session, /signin leads straight back here.
        clearSession();
        go("/signin");
      } else setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      live = false;
    };
  }, []);

  const wanted = search.trim().toLowerCase();
  const shown = (forms ?? []).filter((f) => `${f.patient} ${f.form}`.toLowerCase().includes(wanted));
  const list = (status: SavedForm["status"], title: string) => {
    const rows = shown.filter((f) => f.status === status);
    if (!rows.length) return null;
    return (
      <section aria-label={title}>
        <h2>{title}</h2>
        <ul className="forms-list">
          {rows.map((f) => (
            <Row
              key={f.id}
              form={f}
              vault={vault!}
              onDeleted={() => setForms((all) => (all ?? []).filter((x) => x.id !== f.id))}
            />
          ))}
        </ul>
      </section>
    );
  };

  return (
    <div className="home forms">
      <header className="forms-top">
        <a className="forms-brand" href="/my-forms">
          <Logo />
          <span>BreezeFill</span>
        </a>
        <AccountMenu account={account} startOpen={accountOpen} />
      </header>
      <main className="forms-main">
        <div className="forms-head">
          <h1>My forms</h1>
          {account?.paid ? (
            <button type="button" className="act act-navy" aria-expanded={starting} onClick={() => setStarting(!starting)}>
              Fill a new form
              <Arrow />
            </button>
          ) : null}
        </div>
        {starting ? <NewForm /> : null}
        {account && !account.paid ? (
          <div className="forms-notice">
            <p>
              <strong>No active subscription.</strong> Subscribe to fill forms here and in the Chrome extension. Have a
              demo code? <a href="/try">Open the demo</a>
            </p>
            <a className="act act-navy" href="/get">
              Subscribe
              <Arrow />
            </a>
          </div>
        ) : null}
        {error ? <p className="get-error" role="alert">{error}</p> : null}
        {!forms && !error && (!account || account.saves_forms) ? <p className="forms-quiet" role="status">Loading your forms…</p> : null}
        {forms && forms.length > 5 ? (
          <input
            className="forms-search"
            type="search"
            aria-label="Search by patient or form"
            placeholder="Search by patient or form"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        ) : null}
        {list("draft", "Unfinished")}
        {list("done", "Finished")}
        {account?.paid && !account.saves_forms ? (
          <p className="forms-quiet">Saved forms aren't available on this account, so download each form when you finish it.</p>
        ) : null}
        {forms && !forms.length ? (
          <p className="forms-quiet">
            No forms yet. Each PDF form you fill is saved here as you go, so you can stop and carry on later.
          </p>
        ) : null}
        {forms?.length && !shown.length ? <p className="forms-quiet">No form matches that.</p> : null}
        {forms?.length ? (
          <p className="forms-quiet">
            Forms are encrypted and stay in your account until you delete them. Sign out on a shared computer.
          </p>
        ) : null}
      </main>
    </div>
  );
}

type Extension = {
  runtime?: {
    lastError?: unknown;
    sendMessage?: (id: string, message: unknown, reply: (answer?: { opened?: boolean }) => void) => void;
  };
};

/**
 * Ask the extension to open its panel beside this page. False when it is not
 * installed, too old to listen (before extension/background.js took this
 * message), or Chrome refused. Call it straight from a click: Chrome opens the
 * panel for nothing less.
 */
function openExtension(): Promise<boolean> {
  return new Promise((resolve) => {
    const runtime = (globalThis as { chrome?: Extension }).chrome?.runtime;
    if (!runtime?.sendMessage) return resolve(false);
    setTimeout(() => resolve(false), 2000);
    try {
      runtime.sendMessage(STORE_ID, { type: "open-panel" }, (answer) => {
        void runtime.lastError; // Read, or Chrome logs it as unhandled.
        resolve(answer?.opened === true);
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Where the form is decides which half of BreezeFill fills it, so it is asked
 * first, as the extension's panel does. A PDF is filled here. For a form on an
 * insurer's website the extension's panel opens beside this page and stays open
 * when the doctor changes tab.
 */
function NewForm() {
  const [panel, setPanel] = useState<"" | "opening" | "open" | "failed">("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const website = () => {
    setPanel("opening");
    void openExtension().then((opened) => setPanel(opened ? "open" : "failed"));
  };

  return (
    <section className="forms-new" aria-labelledby="new-form-title">
      <h2 id="new-form-title" ref={heading} tabIndex={-1}>Where is the form?</h2>
      <div className="forms-ways">
        <button type="button" className={panel ? "is-chosen" : undefined} onClick={website}>
          <strong>On the insurer's website</strong>
          <span>Opens the BreezeFill extension, to fill the form on their page.</span>
        </button>
        <a href="/app?new=1">
          <strong>It's a PDF</strong>
          <span>Upload the blank form here and download it filled.</span>
        </a>
      </div>
      <div className="forms-website" role="status">
        {panel === "open" ? (
          <>
            <p><strong>BreezeFill is open beside this page.</strong> It stays open when you change tabs.</p>
            <ol>
              <li>Go to the tab with the insurer's form.</li>
              <li>
                Click the BreezeFill icon at the top right of Chrome, once. That lets BreezeFill work on that page. If
                you can't see the icon, click the puzzle piece first.
              </li>
              <li>Carry on in the panel.</li>
            </ol>
          </>
        ) : null}
        {panel === "failed" ? (
          <>
            <p>
              <strong>BreezeFill didn't open.</strong> The extension may not be installed in this browser, or it may be
              an older version. <a href="/install">Get the latest version</a>
            </p>
            <p>
              If you already have it, open the insurer's form in Chrome and click the BreezeFill icon at the top right.
            </p>
          </>
        ) : null}
        {panel === "open" || panel === "failed" ? (
          <p>Forms filled this way stay on the insurer's website and aren't saved in My forms.</p>
        ) : null}
      </div>
    </section>
  );
}

/** The top-right button, and what the doctor told us when they set up. */
function AccountMenu({ account, startOpen }: { account: Account | null; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [details, setDetails] = useState<DoctorDetails | null>();
  const [error, setError] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open || !account || details !== undefined) return;
    let live = true;
    setError("");
    getDetails()
      .then((found) => live && setDetails(found))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [open, account, details]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    const onPress = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
    };
  }, [open]);

  async function leave() {
    await signOut();
    go("/");
  }

  const plan = !account ? "" : account.unlimited ? "Unlimited" : account.paid ? "Monthly subscription" : "No active subscription";
  const rows = (pairs: [string, React.ReactNode][]) => (
    <dl>
      {pairs.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value || "Not given"}</dd>
        </div>
      ))}
    </dl>
  );

  return (
    <div className="forms-account" ref={box}>
      <button
        type="button"
        ref={button}
        className="forms-account-button"
        aria-expanded={open}
        aria-controls="account-summary"
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="6.5" r="3.5" />
          <path d="M3 17.5c.6-3.6 3.4-5.5 7-5.5s6.4 1.9 7 5.5" />
        </svg>
        Account
      </button>
      {open ? (
        <section className="forms-account-panel" id="account-summary" aria-label="Your account">
          {account ? (
            <>
              {rows([["Plan", plan], ["Email", account.email], ["Username", account.username]])}
              <h2>Your details</h2>
              {error ? <p className="get-error" role="alert">{error}</p> : null}
              {details === undefined ? (
                error ? null : <p role="status">Loading…</p>
              ) : (
                rows([
                  ["Name", details?.full_name],
                  ["MCR number", details?.mcr_number],
                  ["Clinic", details?.clinic_name],
                  ["Address", details?.clinic_address],
                  ["Phone", details?.clinic_phone],
                  ["Signature", details?.signature ? <img src={`data:image/png;base64,${details.signature}`} alt="Your signature" /> : null],
                ])
              )}
            </>
          ) : (
            <p role="status">Loading…</p>
          )}
          <div className="forms-account-do">
            <a href="/details">Edit details</a>
            <button type="button" onClick={leave}>Sign out</button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-SG", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

function Row({ form, vault, onDeleted }: { form: SavedForm; vault: Vault; onDeleted: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const who = form.patient || "No patient name yet";

  const attempt = async (doing: string, work: () => Promise<void>) => {
    setBusy(doing);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy("");
  };
  const download = () =>
    attempt("Downloading…", async () => {
      const pdf = await filledPdf(vault, form.id);
      const url = URL.createObjectURL(pdf);
      const a = document.createElement("a");
      a.href = url;
      a.download = pdf.name;
      a.click();
      URL.revokeObjectURL(url);
    });
  const remove = () =>
    attempt("Deleting…", async () => {
      await deleteForm(form.id);
      onDeleted();
    });

  return (
    <li className="forms-row">
      <div className="forms-what">
        <strong>{who}</strong>
        <span>{form.form || "Form not uploaded yet"}</span>
        <span>
          {form.status === "draft" && form.at ? `Stopped at: ${form.at} · ` : ""}
          <time dateTime={form.updated}>{when(form.updated)}</time>
        </span>
        {error ? <span className="get-error" role="alert">{error}</span> : null}
      </div>
      <div className="forms-do">
        {busy ? (
          <span role="status">{busy}</span>
        ) : asking ? (
          <>
            <span>Delete for good?</span>
            <button type="button" className="is-delete" onClick={remove}>Delete</button>
            <button type="button" onClick={() => setAsking(false)}>Keep</button>
          </>
        ) : (
          <>
            {form.status === "done" ? (
              <button type="button" className="is-main" aria-label={`Download ${who}`} onClick={download}>Download</button>
            ) : null}
            <a
              className={form.status === "draft" ? "is-main" : undefined}
              aria-label={`${form.status === "draft" ? "Continue" : "Open"} ${who}`}
              href={`/app?form=${form.id}`}
            >
              {form.status === "draft" ? "Continue" : "Open"}
            </a>
            <button type="button" aria-label={`Delete ${who}`} onClick={() => setAsking(true)}>Delete</button>
          </>
        )}
      </div>
    </li>
  );
}
