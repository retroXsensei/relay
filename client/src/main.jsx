import { Component } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist-mono/index.css';
import './styles.css';
import { App } from './App.jsx';
import { MODE, connect } from './relay.js';
import { PairPage } from './views/Pocket.jsx';

/** The daemon keeps running whatever happens here, so a crash in the interface only needs a way back. */
class Recover extends Component {
  state = { error: null };
  static getDerivedStateFromError = (error) => ({ error });
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="empty" role="alert">
        <h1>The interface hit an error</h1>
        <p>Your queue is not affected. {this.state.error.message}</p>
        <button type="button" className="button primary" onClick={() => location.reload()}>Reload</button>
      </main>
    );
  }
}

const pairing = MODE === 'pair';
if (!pairing) connect();
createRoot(document.getElementById('root')).render(<Recover>{pairing ? <PairPage /> : <App />}</Recover>);
