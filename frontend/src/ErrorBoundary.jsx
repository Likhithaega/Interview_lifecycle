import { Component } from "react";

// Shows the error instead of a blank page.
export default class ErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error(error, info); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="card narrow">
        <h2>Something went wrong</h2>
        <p className="error">{String(this.state.error?.message || this.state.error)}</p>
        <button className="btn primary" onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}
