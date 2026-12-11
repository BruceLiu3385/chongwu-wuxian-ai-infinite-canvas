import { useEffect, useRef } from "react";
import { ArrowRight, ArrowUpRight, AudioLines, Boxes, Clapperboard, Film, FolderOpen, Layers, Plus, SlidersHorizontal } from "lucide-react";
import { Link } from "react-router-dom";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import "./home.css";

function MountainStudy() {
    const ref = useRef<HTMLCanvasElement>(null);
    useEffect(() => {
        const canvas = ref.current!;
        const paint = () => {
            const { width, height } = canvas.getBoundingClientRect();
            const dpr = Math.min(devicePixelRatio, 2);
            canvas.width = width * dpr;
            canvas.height = height * dpr;
            const g = canvas.getContext("2d");
            if (!g || !width || !height) return;
            g.scale(dpr * width / 600, dpr * height / 330);
            const heightAt = (x: number, z: number) => {
                const f = (cx: number, cz: number, radius: number, h: number) => h * Math.exp(-((x-cx)**2 + (z-cz)**2) / (radius*radius));
                return f(0.46,0.50,.26,138) + f(.72,.60,.19,96) + f(.23,.69,.18,64) + f(.57,.2,.12,32);
            };
            for (let row=0; row<=84; row++) {
                const z=row/84;
                g.beginPath();
                for (let col=0; col<=160; col++) {
                    const x=col/160, h=heightAt(x,z);
                    const ridge = 1 + .105*Math.sin(24*x+11*z)+.065*Math.cos(40*x-19*z)+.029*Math.sin(71*x+20*z);
                    const px = x*590 + (z-.5)*140 - 8;
                    const py = 145 + 175*z - 32*x - h*ridge;
                    if (!col) g.moveTo(px,py); else g.lineTo(px,py);
                }
                g.strokeStyle = 'rgba(193,224,177,' + (.2+.55*Math.sin(z*Math.PI)) + ')';
                g.lineWidth=.83; g.stroke();
            }
        };
        const resize = new ResizeObserver(paint); resize.observe(canvas); paint();
        return () => resize.disconnect();
    }, []);
    return <canvas ref={ref} aria-hidden="true" className="cw-landscape"/>;
}

export default function Home() {
    const projects = useCanvasStore(state=>state.projects);
    const hydrated = useCanvasStore(state=>state.hydrated);
    return <main className="cw-home"><div className="cw-home-inner">
        <header className="cw-home-heading"><div><span className="cw-kicker">CHONGWU STUDIO</span><h1>创作工作台</h1></div>
            <Link to="/services" className="cw-utility"><SlidersHorizontal size={16}/> 服务中心</Link></header>
        <section className="cw-hero">
            <div className="cw-hero-copy"><span className="cw-hero-label"><Layers size={17}/> 崇伍无限画布</span>
                <h2>分镜与视频创作</h2>
                <p>连接参考素材和生成节点，逐段预览，导出成片。</p>
                <div className="cw-actions"><Link className="cw-main-link" to="/canvas?mode=new"><Plus size={16}/>新建画布</Link>
                    <Link className="cw-text-link" to="/canvas">画布库 <ArrowUpRight size={15}/></Link></div>
            </div><MountainStudy/>
        </section>
        <div className="cw-work-tools">
          <Link to="/canvas?mode=recent&cwStudio=video"><Clapperboard/><span><strong>视频工坊</strong><small>参考生成 · 分段复刻 · 尾帧续接</small></span><ArrowUpRight/></Link>
          <Link to="/services?tab=voice"><AudioLines/><span><strong>声音制作</strong><small>语音转写 · 配音 · 参考音色</small></span><ArrowUpRight/></Link>
          <Link to="/services?tab=publish"><Film/><span><strong>成片发布</strong><small>选择成片、平台和发布账号</small></span><ArrowUpRight/></Link>
        </div>
        <section className="cw-recent"><header><h2>最近画布</h2><Link to="/canvas">全部画布 <ArrowRight size={15}/></Link></header>
          {!hydrated ? <p>正在读取本机项目…</p> : projects.length ? <div className="cw-project-list">{projects.slice(0,6).map(project=><Link to={'/canvas/'+project.id} key={project.id}><FolderOpen size={23}/><strong>{project.title}</strong><small>{project.nodes.length} 个节点</small><ArrowUpRight size={15}/></Link>)}</div>
          : <div className="cw-empty"><Boxes size={28}/><div><strong>还没有画布</strong><p>新建画布后，可以从这里继续上次的分镜。</p></div><Link to="/canvas?mode=new"><Plus size={16}/>新建画布</Link></div>}
        </section>
        <footer>崇伍无限画布 <span>基于 <a href="https://github.com/basketikun/infinite-canvas" target="_blank" rel="noreferrer">basketikun / infinite-canvas</a></span></footer>
    </div></main>;
}
