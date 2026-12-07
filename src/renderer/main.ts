// Renderer entry: lays out the sidebar and the terminal area.
// The sidebar content and terminals are added in Task 8.
import './styles.css';

const sidebar = document.getElementById('sidebar');
if (sidebar) sidebar.dataset.platform = window.mindal.platform;
