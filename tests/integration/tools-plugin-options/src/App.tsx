import { useState } from 'react';
import Logo from './logo.svg';
import './App.less';
import './App.scss';

const App = () => {
  const [selected, setSelected] = useState(false);
  return (
    <main>
      <p className="less-box">less</p>
      <p className="scss-box">scss</p>
      <button
        type="button"
        aria-label="Select logo"
        aria-pressed={selected}
        onClick={() => setSelected(!selected)}
      >
        {typeof Logo === 'string' ? <img src={Logo} alt="" /> : <Logo />}
      </button>
    </main>
  );
};

export default App;
