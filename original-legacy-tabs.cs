using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Accessibility;

// Chromium exposes the translated tab labels through its renderer accessibility
// provider. Use only the named label's declared default action, never an ancestor.
public static class RocketNativeTabs {
    delegate bool Visitor(IntPtr hwnd, IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visitor visit, IntPtr context);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int capacity);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objID, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IAccessible obj);
    [DllImport("oleacc.dll")] static extern int AccessibleChildren(IAccessible parent, int start, int count,
        [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex=2)] object[] children, out int obtained);

    sealed class Match { public IAccessible owner; public int id; public string verb; }

    static void Walk(IAccessible o, int id, string[] names, List<Match> matches, int depth, ref int visited) {
        if (++visited > 30000 || depth > 120) throw new InvalidOperationException("Accessibility tree exceeds lookup budget.");
        string name = null;
        try {name = o.get_accName(id);} catch (COMException) {}
        if (Array.IndexOf(names, name) >= 0) {
            int role = Convert.ToInt32(o.get_accRole(id)), state = Convert.ToInt32(o.get_accState(id));
            // ROLE_SYSTEM_STATICTEXT; unavailable/invisible/offscreen elements do not qualify.
            if (role == 41 && (state & 0x18001) == 0) {
                string verb = o.get_accDefaultAction(id);
                if (!String.IsNullOrWhiteSpace(verb)) matches.Add(new Match{owner=o,id=id,verb=verb});
            }
        }
        if (id != 0) return;
        int n = o.accChildCount;
        if (n <= 0) return;
        for (int from=0; from<n;) {
            object[] children = new object[Math.Min(128,n-from)];
            int found;
            int hr = AccessibleChildren(o,from,children.Length,children,out found);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            if (found==0) break;
            for (int i=0;i<found;i++) {
                IAccessible child=children[i] as IAccessible;
                if(child!=null) Walk(child,0,names,matches,depth+1,ref visited);
                else if(children[i] is int) Walk(o,(int)children[i],names,matches,depth+1,ref visited);
            }
            from+=found;
        }
    }
    internal static string[] Names(string page) {
        switch(page) {
            case "Jobs":return new[]{"批量任务","Jobs"};
            case "Tree":return new[]{"博弈树","Tree"};
            case "Strategy":return new[]{"策略","Strategy"};
            case "Settings":return new[]{"设置","Settings"};
            default:throw new ArgumentException("Unknown RocketSolver tab.");
        }
    }
    public static string Perform(IntPtr main, string page, bool invoke) {
        var names=Names(page);
        var widgets=new List<IntPtr>();
        EnumChildWindows(main,(w,unused)=>{
            var cls=new StringBuilder(180);
            if(IsWindowVisible(w) && GetClassName(w,cls,cls.Capacity)>0 && cls.ToString()=="Chrome_RenderWidgetHostHWND") widgets.Add(w);
            return true;
        },IntPtr.Zero);
        var matches=new List<Match>();int visited=0;
        foreach(var w in widgets){
            Guid iid=typeof(IAccessible).GUID;
            IAccessible client;
            if(AccessibleObjectFromWindow(w,unchecked((uint)-4),ref iid,out client)==0 && client!=null)
                Walk(client,0,names,matches,0,ref visited);
        }
        if(matches.Count!=1) throw new InvalidOperationException("Expected one visible tab label with a default action: "+page+"; found "+matches.Count);
        var m=matches[0];if(invoke)m.owner.accDoDefaultAction(m.id);
        return m.verb;
    }
}
