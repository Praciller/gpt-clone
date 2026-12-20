import ReactDOM from 'react-dom/client'
import App from './App'
import { EmailAction } from './EmailAction'
import './styles.css'
import './chat-tools.css'

const fragment = new URLSearchParams(window.location.hash.slice(1))
const purpose = fragment.has('verify') ? 'verify' : 'reset'
const token = window.location.pathname === '/account/email' ? fragment.get(purpose) : null
if (token !== null) window.history.replaceState(null, '', '/')

ReactDOM.createRoot(document.getElementById('root')!).render(
  token === null ? <App /> : <EmailAction token={token} purpose={purpose} />,
)
