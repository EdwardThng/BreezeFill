import { useEffect, useState } from "react";
import { go } from "./Account";
import { getSession, SignInRequiredError } from "./api";
import { Arrow } from "./landing/Hero";
import Logo from "./landing/Logo";
import { deleteForm, filledPdf, listForms, openVault, type SavedForm, type Vault } from "./savedForms";
import "./myforms.css";

/**
 * /my-forms: every form the doctor has worked on. The ones left halfway come
 * first, each a click from where it was left, then the finished ones, to
 * download again or open. A form stays until it is deleted here.
 */
export default function MyForms() {
  const [vault, setVault] = useState<Vault | null>(null);
  const [forms, setForms] = useState<SavedForm[] | null>(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!getSession()) return go("/signin");
    let live = true;
    (async () => {
      const key = await openVault();
      const found = await listForms(key);
      if (!live) return;
      setVault(key);
      setForms(found);
    })().catch((e) => {
      if (!live) return;
      if (e instanceof SignInRequiredError) go("/signin");
      else setError(e instanceof Error ? e.message : String(e));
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
        <a className="forms-brand" href="/">
          <Logo />
          <span>BreezeFill</span>
        </a>
        <a href="/account">My account</a>
      </header>
      <main className="forms-main">
        <div className="forms-head">
          <h1>My forms</h1>
          <a className="act act-navy" href="/app?new=1">
            Fill a new form
            <Arrow />
          </a>
        </div>
        {error ? <p className="get-error" role="alert">{error}</p> : null}
        {!forms && !error ? <p className="forms-quiet" role="status">Loading your forms…</p> : null}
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
