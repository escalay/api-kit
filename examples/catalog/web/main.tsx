import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'

const root = createRoot(document.getElementById('root')!)
fetch('/local/session', { method: 'POST', headers: { 'x-forma': 'preview' } })
  .then((response) => {
    if (!response.ok) throw Error('Check the local preview address.')
    root.render(<App />)
  })
  .catch(() => root.render(<main role="alert">Could not open the local preview. Check the address and reload.</main>))
