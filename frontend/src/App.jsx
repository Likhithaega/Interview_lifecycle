import { useState } from "react";
import Apply from "./pages/Apply.jsx";
import InterviewEntry from "./pages/InterviewEntry.jsx";
import Dashboard from "./pages/Dashboard.jsx";

const interviewId = new URLSearchParams(window.location.search).get("interview");

export default function App() {
  const [view, setView] = useState("careers");

  // Personal interview link: show only the interview, nothing else.
  if (interviewId) {
    return (
      <div className="app">
        <header className="topbar">
          <div className="brand">🤖 AI Hiring Agent</div>
          <span className="muted small push-right">Candidate interview</span>
        </header>
        <main className="content">
          <InterviewEntry id={interviewId} />
        </main>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">🤖 AI Hiring Agent</div>
        <nav className="menu">
          <button className={"menu-item" + (view === "careers" ? " active" : "")} onClick={() => setView("careers")}>Careers</button>
          <button className={"menu-item" + (view === "dashboard" ? " active" : "")} onClick={() => setView("dashboard")}>Recruiter dashboard</button>
        </nav>
      </header>

      <main className="content">
        {view === "careers" ? <Apply /> : <Dashboard />}
      </main>
    </div>
  );
}
