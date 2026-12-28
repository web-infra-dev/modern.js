import 'server-only';
import { Suspense } from 'react';
import styles from './App.module.less';
import { Counter } from './components/Counter';
import { getCountState } from './components/ServerState';
import Suspended from './components/Suspended';

const App = () => {
  const countStateFromServer = getCountState();
  return (
    <main className={styles.root}>
      <Suspense fallback={<div>Loading...</div>}>
        <Suspended />
      </Suspense>
      <Counter />
      <p>
        countStateFromServer: <output>{countStateFromServer}</output>
      </p>
    </main>
  );
};

export default App;
