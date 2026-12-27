(() => {
  "use strict";
  const seed = [
    { id: "demo-1", title: "Verify virtual cursor mapping", bucket: "In Progress", completed: false },
    { id: "demo-2", title: "Run the synthetic task workflow", bucket: "Roadmap", completed: false },
    { id: "demo-3", title: "Review local evidence bundle", bucket: "Review", completed: true },
  ];
  const storageKey = "apc-demo-target-v1";
  let tasks = load();
  const $ = (selector) => document.querySelector(selector);
  const escapeHtml = (value) => String(value).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
  function load(){ try { const value=JSON.parse(localStorage.getItem(storageKey)); return Array.isArray(value)?value:structuredClone(seed); } catch { return structuredClone(seed); } }
  function save(){ localStorage.setItem(storageKey,JSON.stringify(tasks)); }
  function status(message){ $("#status").textContent=message; }
  function render(){
    const filter=$("#search").value.trim().toLowerCase();
    const density=$("#density").value;
    const visible=tasks.filter((task)=>!filter||task.title.toLowerCase().includes(filter)||task.bucket.toLowerCase().includes(filter));
    $("#task-count").textContent=`${visible.length} of ${tasks.length} tasks`;
    $("#empty-state").hidden=visible.length>0;
    $("#task-list").innerHTML=visible.map((task)=>`<li class="task ${task.completed?"completed":""} ${density==="compact"?"compact":""}" data-task-id="${escapeHtml(task.id)}">
      <input class="complete-task" type="checkbox" aria-label="Mark ${escapeHtml(task.title)} complete" ${task.completed?"checked":""}>
      <span><span class="task-title">${escapeHtml(task.title)}</span><span class="task-meta">Synthetic ID ${escapeHtml(task.id)}</span></span>
      <span class="bucket">${escapeHtml(task.bucket)}</span>
      <button class="delete-button" type="button" aria-label="Delete ${escapeHtml(task.title)}">Delete</button>
    </li>`).join("");
    document.querySelectorAll(".complete-task").forEach((checkbox)=>checkbox.addEventListener("change",(event)=>{
      const id=event.target.closest(".task").dataset.taskId; const task=tasks.find((item)=>item.id===id); if(task){task.completed=event.target.checked;save();render();status(`${task.title} ${task.completed?"completed":"reopened"}.`);}
    }));
    document.querySelectorAll(".delete-button").forEach((button)=>button.addEventListener("click",(event)=>{
      const row=event.target.closest(".task"); const task=tasks.find((item)=>item.id===row.dataset.taskId); tasks=tasks.filter((item)=>item.id!==row.dataset.taskId);save();render();status(`Deleted ${task?.title||"task"}.`);
    }));
  }
  function createTask(){
    const input=$("#task-title"); const title=input.value.trim();
    if(!title){status("Task title is required.");input.focus();return;}
    const task={id:`demo-${Date.now()}`,title,bucket:$("#task-bucket").value,completed:false};
    tasks.unshift(task);save();input.value="";render();status(`Created ${title}.`);
  }
  $("#create-task").addEventListener("click",createTask);
  $("#task-title").addEventListener("keydown",(event)=>{if(event.key==="Enter")createTask();});
  $("#search").addEventListener("input",render);
  $("#density").addEventListener("change",render);
  $("#reset-demo").addEventListener("click",()=>{tasks=structuredClone(seed);save();$("#search").value="";render();status("Synthetic data reset.");});
  render();
})();
