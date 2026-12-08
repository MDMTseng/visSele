import { connect } from 'react-redux'
import React , { useState,useEffect,useRef } from 'react';
import * as DefConfAct from 'REDUX_STORE_SRC/actions/DefConfAct';
import  Icon  from 'antd/lib/icon';
import  Menu  from 'antd/lib/menu';
import  Button  from 'antd/lib/button';
import  Input  from 'antd/lib/input';
import  Tag  from 'antd/lib/tag';
import Card from 'antd/lib/card';
import  Dropdown  from 'antd/lib/dropdown';
import {CusDisp_DB} from 'UTIL/DB_Query';
import  Tabs  from 'antd/lib/tabs';
import { useSelector,useDispatch } from 'react-redux';

import Table from 'antd/lib/table';
import { defFileFilter } from 'UTIL/BPG_Protocol';
import * as UIAct from 'REDUX_STORE_SRC/actions/UIAct';
import dclone from 'clone';
import Layout from 'antd/lib/layout';
const { Header, Content, Footer, Sider } = Layout;

import { websocket_autoReconnect, websocket_reqTrack, copyToClipboard, ConsumeQueue ,defFileGeneration,GetObjElement, dictLookUp} from 'UTIL/MISC_Util';
import { mkLog } from 'UTIL/logger';
const log = mkLog('ui.rdx');
import Typography from 'antd/lib/typography';
const { Paragraph, Title } = Typography;
import { WarningOutlined,CheckOutlined,BulbOutlined,SaveOutlined,ReloadOutlined,CameraOutlined } from '@ant-design/icons';
const { CheckableTag } = Tag;
import Divider from 'antd/lib/divider';
import Slider from 'antd/lib/slider';
import InputNumber from 'antd/lib/input-number';

import Switch from 'antd/lib/switch';
import * as BASE_COM from 'JSSRCROOT/component/baseComponent.jsx';
// The peripheral panels below read link state and reach the device API through
// these. They have been used since the phase-C move out of Redux (3036192c,
// 2026-08-16) and the import never came with them: three panels that only
// render when their device is actually connected, so the ReferenceError waited
// a month for somebody to plug in a SLID.
import { usePerifConn, getPerifAPI } from '../perif/PerifAPI';
let BPG_FileBrowser = BASE_COM.BPG_FileBrowser;

const { TabPane } = Tabs;

function Array_NtoM(N,M)
{
  let Len=M-N+1;
  return [ ...Array(Len).keys() ].map( i => i+N);
}


function SingleDisplayEditUI({ displayInfo, onUpdate, onCancel, BPG_Channel,onDelete }) {
  const [displayEditInfo, setDisplayEditInfo] = useState(undefined);

  let fileSelectFilter = defFileFilter;
  const [fileBrowserInfo, setFileBrowserInfo] = useState(undefined);

  useEffect(() => {
    setDisplayEditInfo(dclone(displayInfo));
  }, [displayInfo]);
  if (displayEditInfo === undefined) return null;
  return <div>
    <Input addonBefore="Name:" className="s width4" value={displayEditInfo.name}
      onChange={e => {
        let dcEI = dclone(displayEditInfo)
        dcEI.name = e.target.value;
        setDisplayEditInfo(dcEI)
      }} />
    <div className="s width2" />
    <Input addonBefore="Cat:" className="s width6" value={displayEditInfo.cat}
      onChange={e => {
        let dcEI = dclone(displayEditInfo)
        dcEI.cat = e.target.value;
        setDisplayEditInfo(dcEI)
      }} />
    {displayEditInfo.targetDeffiles.map((dfs, id) => {

      return [
        <Input addonBefore="Tag:" value={dfs.tags} key={id + "_input"}
          onChange={e => {

            let dcEI = dclone(displayEditInfo);
            let tarDef = dcEI.targetDeffiles[id];
            tarDef.tags = e.target.value

            setDisplayEditInfo(dcEI)
          }} />,
        "Def[" + id + "]:" + dfs.name + ":" + dfs.featureSet_sha1 + "  " + dfs.path,
        <Button key={id + "_Button"}
          onClick={() => {
            let fileS =
            {
              path: "data/",
              selected: (path, info) => {

                let PromArr = [
                  new Promise((resolve, reject) => {
                    BPG_Channel("LD", 0,
                      { filename: path },
                      undefined, { resolve, reject }
                    );
                    setTimeout(() => reject("Timeout"), 5000)
                  }),
                  new Promise((resolve, reject) => {
                    BPG_Channel("FB", 0, {//"FB" is for file browsing
                      path: "./",
                      depth: 0,
                    }, undefined, { resolve, reject });
                    setTimeout(() => reject("Timeout"), 5000)
                  })
                ];
                Promise.all(PromArr).
                  then((pkts) => {
                    if (pkts[0][0].type != "FL") return;
                    if (pkts[1][0].type != "FS") return;
                    let dataFolderPath = pkts[1][0].data.path;
                    let machInfo = pkts[0][0].data;
                    //console.log(pkts[0].data);
                    let dcEI = dclone(displayEditInfo);
                    let tarDef = dcEI.targetDeffiles[id];
                    tarDef.hash = machInfo.featureSet_sha1;
                    tarDef.featureSet_sha1 = machInfo.featureSet_sha1;
                    tarDef.featureSet_sha1_pre = machInfo.featureSet_sha1_pre;
                    tarDef.featureSet_sha1_root = machInfo.featureSet_sha1_root;


                    tarDef.path = path.replace(dataFolderPath, "").replace(/^\//, "");
                    tarDef.name = machInfo.name
                    //console.log(dcEI);
                    setDisplayEditInfo(dcEI)

                  })
                  .catch((err) => {
                  })

              },
              filter: fileSelectFilter
            }
            setFileBrowserInfo(fileS);
          }}
          style={{ width: '30%' }}
        >
          loadDefFile
        </Button>]
    }
    )}
    {fileBrowserInfo === undefined ? null :
      <BPG_FileBrowser key="BPG_FileBrowser"
        className="width8 modal-sizing"
        searchDepth={4}
        path={fileBrowserInfo.path}
        visible={true}
        BPG_Channel={BPG_Channel}
        onFileSelected={(filePath, fileInfo) => {
          fileBrowserInfo.selected(filePath, fileInfo);
          setFileBrowserInfo(undefined);
        }}
        onCancel={() => {
          setFileBrowserInfo(undefined);
        }}
        fileFilter={fileBrowserInfo.filter} />
    }



    <Button key="onUpdate_btn"
      onClick={() => onUpdate(displayEditInfo)}
      style={{ width: '30%' }}
    >
      OK
    </Button>


    <Button key="onCancel_btn"
      onClick={onCancel}
      style={{ width: '30%' }}
    >
      Cancel
    </Button>

    
    <Divider/>
       
    <Button key="onDel_btn" danger
      onClick={() => onDelete(displayInfo)}
      style={{ width: '30%' }}
    >
      DEL
    </Button>
  </div>
}

function SingleDisplayUI({ displayInfo }) {
  const canvasRef = React.useRef(null)


  return <div>
    <Title level={2}>{displayInfo.name}</Title>
    Name:{displayInfo.name}
    <br />
    Cat:{displayInfo.cat}
    <br />
   
    {/* {displayInfo.targetDeffiles.map((dfs, id) =>
      <pre>
      {"Def[" + id + "]:" + JSON.stringify(displayInfo.targetDeffiles[id], null, 2)}
      </pre>
    )} */}
      {displayInfo.targetDeffiles.map((dfs, id) =>
        <pre>
        {"Path[" + id + "]:" + dfs.path}
        <br />
        {"tags[" + id + "]:" + dfs.tags}

        </pre>
      )}
    
  </div>
}

function CustomDisplayUI({ BPG_Channel, defaultFolderPath, onChange=_=>_ }) {
  const [safeCheckUI, setSafeCheckUI] = useState({
    content:<>
      確認進入設定介面？
      <br/>
      <Button onClick={() => {safeCheckUI.onOK();}} style={{ width: '30%' }} >
            OK
      </Button>
    </>,
    onOK:()=>{
      setSafeCheckUI(undefined);
      refreshData();
    }
  });



  const [displayInfo, setDisplayInfo] = useState(undefined);
  const [displayEle, setDisplayEle] = useState(undefined);
  const _mus = useSelector(state => state.UIData.machine_custom_setting);

  function refreshData()
  {
    setDisplayInfo(undefined);
    CusDisp_DB.read(_mus.cusdisp_db_fetch_url,".").then(data => {
      setDisplayInfo(data.prod);
      onChange(data);
    }).catch(e => {
    });
  }

  useEffect(() => {
    return () => {
      log.debug("[didUpdate]");
    };
  }, []);

  // useEffect(() => {
  //   console.log("2,count->useEffect>>");
  // },[displayInfo]);

  let UI = [];
  if (displayInfo !== undefined && safeCheckUI==undefined) {
    UI = [];


    if (displayEle === undefined) {

      UI.push(
        <Button type="dashed"
          onClick={() => {
            CusDisp_DB.create(_mus.cusdisp_db_fetch_url,{ name: "新設定", targetDeffiles: [{}] }, undefined).then(() => {
              CusDisp_DB.read(_mus.cusdisp_db_fetch_url,".").then(data => {
                setDisplayInfo(data.prod);

                setDisplayEle(data.prod[data.prod.length - 1]);
              }).catch(e => {
              });
            });
          }}
          style={{ width: '60%' }}
        >
          Add field
        </Button>)
      UI.push(displayInfo.map(info =>
        <div>
          <SingleDisplayUI displayInfo={info} />
          <Button
            onClick={() => {

              setDisplayEle(info);
            }}
            style={{ width: '60%' }}
          >
            EDIT
          </Button>
        </div>
      ))


    }
    else {


      UI.push(
        <div>
          <SingleDisplayEditUI displayInfo={displayEle} BPG_Channel={BPG_Channel} key="SingleDisplayEditUI"
            onUpdate={(updatedEle) => {
              CusDisp_DB.update(_mus.cusdisp_db_fetch_url,updatedEle, displayEle._id).then(() => {
                CusDisp_DB.read(_mus.cusdisp_db_fetch_url,".").then(data => {
                  setDisplayInfo(data.prod);
                  setDisplayEle();
                  
                  refreshData();
                }).catch(e => {
                });
              });
            }
            }

            onDelete={(info)=>{
                
              let checkUI={
                content:<>
                  確認刪除 {info.name}？
                  <br/>
                  <Button danger onClick={() => {checkUI.onOK();}} style={{ width: '5%' }} >
                        OK
                  </Button>
                  <Button onClick={() => {checkUI.onCancel();}} style={{ width: '50%' }} >
                        Cancel
                  </Button>
                </>,
                onOK:()=>{
                  setSafeCheckUI(undefined);
                  setDisplayInfo(undefined);
                  setDisplayEle(undefined);
                  CusDisp_DB.delete(_mus.cusdisp_db_fetch_url,info._id).then(() => {
    
                    CusDisp_DB.read(_mus.cusdisp_db_fetch_url,".").then(data => {
                      setDisplayInfo(data.prod);
                    }).catch(e => {
                    });
                  });
    
                },
                onCancel:()=>{
                  setSafeCheckUI(undefined);
                }


              }
              

              setSafeCheckUI(checkUI)

            }}

            onCancel={() => {
              setDisplayEle();
            }} />

        </div>
      )

      // UI.push(
      // <Button  
      //   onClick={() => {
      //     CusDisp_DB.update({name:"OKOK",targetDeffiles:[{hash:""}]},displayEle._id).then(()=>{

      //       CusDisp_DB.read(".").then(data=>{
      //         console.log(displayInfo);
      //         setDisplayInfo(data.prod);
      //         setDisplayEle(undefined);
      //       }).catch(e=>{
      //         console.log(e);
      //       });
      //     });
      //   }}
      //   style={{ width: '30%' }}
      // >
      //   mod
      // </Button>);


    }

  }
  else if(safeCheckUI!==undefined)
  {
    UI=<>
      {safeCheckUI.content}


    </>
  }



  return (

    <Layout style={{ height: "100%" }}>
      {/* <Layout.Header style={{ color: '#FFFFFF' }} >Header</Layout.Header> */}
      {/* <Layout.Sider  style={{ color: '#FFFFFF' }} collapsible collapsed={collapsed} 
        onCollapse={()=>setCollapsed(!collapsed)}
        onMouseOut={()=>(collapsed)?null:setCollapsed(true)}
        onMouseOver={()=>(collapsed)?setCollapsed(false):null}
        >
          Sider
        </Layout.Sider> */}
      <Layout>
        <Layout.Content style={{ padding: '50px 50px', overflow: "scroll" }}>{UI}</Layout.Content>
        <Layout.Footer>Custom UI v0.0.0</Layout.Footer>
      </Layout>

    </Layout>
  );
}

export function CustomDisplaySelectUI({onSelect}) {
  const [displayInfo, setDisplayInfo] = useState(undefined);
  const [catSet, setCatSet] = useState(undefined);
  const [displayEle, setDisplayEle] = useState(undefined);
  
  const dispatch = useDispatch();
  const ACT_WS_SEND_BPG= (id, tl, prop, data, uintArr, promiseCBs) => dispatch(UIAct.EV_WS_SEND_BPG(id, tl, prop, data, uintArr, promiseCBs));
  const CORE_ID = useSelector(state => state.ConnInfo.CORE_ID);
  
  const _mus = useSelector(state => state.UIData.machine_custom_setting);


  function catSetUpdate()
  {    
    CusDisp_DB.read(_mus.cusdisp_db_fetch_url,".").then(data=>{
    let dispInfo = data.prod;
    setDisplayInfo(dispInfo);
    let catArr=dispInfo.map(dispI=>dispI.cat).filter(cat=>cat!==undefined);
    let uniCat = [...new Set(catArr)].sort(); 
    let icat={};
    uniCat.forEach(cat=>{
      let catInfo={
        set:dispInfo.filter(dispI=>cat.includes(dispI.cat))
      }
      icat[cat]=catInfo
    })


    let undefSet = dispInfo.filter(dispI=>dispI.cat===undefined || dispI.cat=="");

    if(undefSet.length>0)
      icat["-NA-"]={set:undefSet};
    setCatSet(icat);
  }).catch(e=>{
  });

  }


  useEffect(() => {
    setDisplayInfo(undefined);
    setCatSet(undefined);
    catSetUpdate();
    return () => {
      log.debug("[didUpdate]");
    };
  },[]);

  
  let UI=[];
  // if(displayInfo!==undefined)
  // {
  //   console.log(displayInfo);
  //   UI=[];
  //     UI.push(displayInfo.map(info=>
  //       <Button onClick={()=>onSelect(info)}>
  //         {info.name}
  //       </Button>
  //     ))
  // }
  
  if(catSet!==undefined)
  {
    UI=
    <Tabs defaultActiveKey="0">
      {Object.keys(catSet).map((cat,cat_idx)=>{


        let catset = catSet[cat].set;
        if( (catset instanceof Array) == false)
        {
          catset=[];
        }
        return <TabPane tab={cat} key={""+cat_idx}>
          {catset
          .sort((A,B)=>(A.name).localeCompare(B.name))
          .map(info=>
            <Button key={info.name} onClick={()=>onSelect(info)} size="large">
              {info.name}
            </Button>
          )}
        </TabPane>
      })}
      <TabPane tab={"__SET__"} key={"SETUP"}>
      <CustomDisplayUI
         BPG_Channel={(...args) =>ACT_WS_SEND_BPG(CORE_ID, ...args)}
         onChange={()=>{
          // catSetUpdate();
         }} />

      
      </TabPane>

    </Tabs>
    
  }
  return (
    UI
  );
}


export function TagDisplay_rdx({Tag_ClassName="InspTag fixed",closable, size="large"})
{
  
  const inspOptionalTag = useSelector(state =>state.UIData.edit_info.inspOptionalTag);
  const defFileTag = useSelector(state =>state.UIData.edit_info.DefFileTag);
  
  const MachTag = useSelector(state =>state.UIData.MachTag);

  const dispatch = useDispatch();
  const ACT_InspOptionalTag_Update= (newTag) => dispatch(dispatch(DefConfAct.InspOptionalTag_Update(newTag)));
  // console.log(inspOptionalTag,defFileTag,MachTag);
  let mergeClassName=Tag_ClassName+" "+size;
  return <>
    {MachTag!==undefined?<Tag className={mergeClassName} key="MACH">{MachTag}</Tag>:null}
    {defFileTag!==undefined?defFileTag.map(tag=><Tag className={mergeClassName} key={tag+"_dfTag"}>{tag}</Tag>):null}

    {inspOptionalTag.map(curTag=>
      <Tag closable={closable} className={mergeClassName+" optional"}  key={curTag+"_inspOptTag"} onClose={(e)=>{
        e.preventDefault();
        let tagToDelete=curTag;
        let NewOptionalTag = inspOptionalTag.filter(tag=>tag!=tagToDelete);
        //console.log(e.target,NewOptionalTag);
        ACT_InspOptionalTag_Update(NewOptionalTag);
        }}>{curTag}</Tag>)}

  </>
}



export const tagGroupsPreset=[
  {
    name:"製程",
    //maxCount:1,
    minCount:1,
    tags:["01首件熱前","02首件熱後","11沖壓成形","21真空熱處理","31滾電金","31滾電錫","35清洗封孔","36連續鍍","測試","全檢"]
  },
  {
    name:"檢測方式",
    tags:["抽檢","全檢","測試"]
  }

]



export function isTagFulFillRequrement(tags,tagGroupsInfo)
{
  
  return tagGroupsInfo.reduce((isFulFill,group)=>{
    if(!isFulFill)return isFulFill;
    let matchCount=tags.reduce((count,tag)=>(group.tags.indexOf(tag)>-1)?count+1:count,0);
    if(group.maxCount!==undefined && matchCount>group.maxCount)
    {
      return false
    }
    if(group.minCount!==undefined && matchCount<group.minCount)
    {
      return false
    }
    return true
  },true)
}
// The same rule as isTagFulFillRequrement, but it says WHICH groups fail and
// how, so the operator can be told instead of staring at a grey play button.
// One entry per violated group: over max (mutually exclusive tags both picked)
// or under min (a required group left empty), with the tags that matched.
export function tagGroupViolations(tags,tagGroupsInfo)
{
  const list=Array.isArray(tags)?tags:[];
  const out=[];
  for(const group of tagGroupsInfo){
    const matched=list.filter((t)=>group.tags.indexOf(t)>-1);
    if(group.maxCount!==undefined && matched.length>group.maxCount)
      out.push({name:group.name,kind:'max',matched,maxCount:group.maxCount});
    else if(group.minCount!==undefined && matched.length<group.minCount)
      out.push({name:group.name,kind:'min',matched,minCount:group.minCount});
  }
  return out;
}
// TAGS THIS OPERATOR KEEPS TYPING, so they stop having to.
//
// Two lists, one storage. RECENT is written by use -- a tag typed into the box
// goes in, most recent first -- and PINNED is written by the operator, and
// outranks recency: a pin is a statement that this one matters regardless of
// when it was last needed.
//
// localStorage, per browser, because that is what "this operator's shortcuts"
// means. It is a convenience: every read and write is guarded, and the whole
// feature is absent rather than broken if storage is unavailable (a private
// window, blocked site data). Nothing here changes what a def contains.
// TODAY, as a tag: 20260917.
//
// LOCAL date, not UTC. The operator's day is the one the shift runs on, and on
// this side of the world UTC rolls over mid-afternoon -- a batch tagged after
// that would carry tomorrow's date, which is exactly the kind of error nobody
// finds until they are looking for the batch a month later.
function todayTag() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate());
}

const LS_RECENT = 'visSele.tags.recent.v1';
const LS_PINNED = 'visSele.tags.pinned.v1';
// Ten. Short on purpose: this list is a shortcut, and a shortcut stops being
// one at the point you have to read it. Past ten the pin is the only thing that
// reliably finds a tag, and the pin is not capped.
const RECENT_CAP = 10;

function lsRead(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [];
  } catch (_) { return []; }
}
function lsWrite(key, list) {
  try { localStorage.setItem(key, JSON.stringify(list)); } catch (_) { /* no-op */ }
}
// Most recent first, no duplicates, capped.
//
// A PINNED tag does not count against the cap and is never evicted by it: the
// cap is there to keep the recency list short, and dropping something the
// operator explicitly kept would be the cap overruling them.
function rememberTags(tags) {
  const prev = lsRead(LS_RECENT);
  const pins = new Set(lsRead(LS_PINNED));
  const next = [...tags];
  for (const t of prev) if (!next.includes(t)) next.push(t);
  // Count only the unpinned ones against the cap; the pinned ones are kept
  // wherever they fall, because they are shown from the pinned list anyway and
  // evicting them here would lose the recency order they come back in with if
  // the operator ever unpins one.
  let kept = 0;
  lsWrite(LS_RECENT, next.filter((t) => pins.has(t) || ++kept <= RECENT_CAP));
}

// newTagFooter: keep the 新標籤 input OUT of the scrolling list and pin it to
// the bottom of this box. Without it the input is the last thing in the list, so
// it scrolls away exactly when the list is long enough to make typing a new tag
// the reasonable thing to do.
export const TagOptions_rdx = ({className,tagGroups=tagGroupsPreset,onFulfill,size="large",newTagFooter=false}) => {
  const inspOptionalTag = useSelector(state => state.UIData.edit_info.inspOptionalTag);
  const defFileTag = useSelector(state => state.UIData.edit_info.DefFileTag);
  const MachTag = useSelector(state => state.UIData.MachTag);
  const dispatch = useDispatch();
  const ACT_InspOptionalTag_Update= (newTag) => dispatch(DefConfAct.InspOptionalTag_Update(newTag));
 
  
  const [newTagStr,setNewTagStr]=useState([]);
  const [tagBoxOpen,setTagBoxOpen]=useState(false);
  const [pinned,setPinned]=useState(()=>lsRead(LS_PINNED));
  const [recent,setRecent]=useState(()=>lsRead(LS_RECENT));
  const addTags=(list)=>{
    const add=list.filter((t)=>!inspOptionalTag.includes(t));
    if(add.length) ACT_InspOptionalTag_Update([...inspOptionalTag,...add]);
    rememberTags(list);
    setRecent(lsRead(LS_RECENT));
  };
  const togglePin=(tag)=>{
    const next = pinned.includes(tag) ? pinned.filter((t)=>t!==tag) : [tag,...pinned];
    setPinned(next); lsWrite(LS_PINNED,next);
  };
  // Pinned first, then recent; a tag already selected is dropped -- offering a
  // shortcut to something that is already on is a row that can only disappoint.
  // Typing filters both, so the box doubles as completion.
  const shortcutTags = (()=>{
    const q = (typeof newTagStr==='string' ? newTagStr : '').trim().toLowerCase();
    const seen = new Set();
    const out = [];
    // Everything the preset groups already offer is one tap away above, so it
    // is not a shortcut -- it would only make this list a second copy of that
    // one. What IS worth seeding: tags this machine and this def already carry
    // and the groups do NOT, which is precisely the set somebody typed by hand.
    const inGroups = new Set();
    for (const g of tagGroups) for (const t of (g.tags || [])) inGroups.add(t);
    const seeded = [...(MachTag || []), ...(defFileTag || [])]
      .filter((t) => typeof t === 'string' && t && !inGroups.has(t));
    for (const t of [...pinned, ...recent, ...seeded]) {
      if (seen.has(t)) continue; seen.add(t);
      if (inspOptionalTag.includes(t)) continue;
      if (q && !t.toLowerCase().includes(q)) continue;
      out.push(t);
    }
    return out;
  })();
  // Split, because the pinned ones are pinned to the BOX and not just to the
  // front of a list: a list that has to be scrolled has lost the point of
  // pinning by the time it is long enough to need scrolling.
  const pinnedTags = shortcutTags.filter((t)=>pinned.includes(t));
  const otherTags  = shortcutTags.filter((t)=>!pinned.includes(t));

  let warnIcon =<WarningOutlined style={{color:"#ff8b20"}}/>;
  let acceptIcon =<CheckOutlined style={{color:"#5191a5"}}/>;

  let returnUI= <div className={className}
    style={newTagFooter ? { display: 'flex', flexDirection: 'column', minHeight: 0 } : undefined}>
    {/* The groups scroll; the input below them does not. A plain wrapper when
        the footer is off, so nothing changes for the other callers. */}
    <div style={newTagFooter
      ? { flex: '1 1 auto', minHeight: 0, overflowY: 'auto' } : undefined}>
    {
    tagGroups.map((group,g_idx)=>{
      let matchCount=inspOptionalTag.reduce((count,tag)=>(group.tags.indexOf(tag)>-1)?count+1:count,0);
      let isFullFill=true;
      if(group.maxCount!==undefined && matchCount>group.maxCount)
      {
        isFullFill=false;
      }
      if(group.minCount!==undefined && matchCount<group.minCount)
      {
        isFullFill=false;
      }

      return[
      // The group's constraint state, published. `isFullFill` is drawn as a
      // tick or a warning triangle and nowhere else, so a test can see THAT a
      // group is unhappy only by classifying an icon, and can never see WHY --
      // which of min/max it broke, or by how much. Those are the numbers the
      // assertion needs: readiness for the play button should be the AND of
      // every group rendered here, and checking that requires the parts.
      <Divider orientation="left" key={"divd_"+group.name+" "+g_idx}
        data-testid="tag-group"
        data-group={group.name}
        data-count={matchCount}
        data-min={group.minCount === undefined ? '' : group.minCount}
        data-max={group.maxCount === undefined ? '' : group.maxCount}
        data-fulfilled={isFullFill ? '1' : '0'}>
        {isFullFill?acceptIcon:warnIcon}{"  "}{group.name}
      </Divider>
      ,group.tags.map((tag,tag_idx)=>{
        let idxOf= inspOptionalTag.indexOf(tag);
        let is_cur_checked =idxOf > -1;
        // data-testid / data-group / data-tag / data-checked.
        //
        // Which group a tag belongs to is the thing a test needs and the thing
        // the rendered DOM does not say: 測試 appears in BOTH 製程 and 檢測方式
        // (and again as a title chip), so every harness here picks the mode by
        // taking the LAST element whose text reads 測試 -- position standing in
        // for meaning. That heuristic is copied in three scripts and breaks the
        // moment a group gains a tag or the groups are reordered. The group is
        // right here at render time; publish it.
        return <Tag key={tag+"_essTag_"+tag_idx}
            data-testid="tag-option"
            data-group={group.name}
            data-tag={tag}
            data-checked={is_cur_checked ? '1' : '0'}
            className={size}
            checked={is_cur_checked}
            color= {is_cur_checked?"#5191a5":"#AAA"}
            onClick={()=>{
              let checked =!is_cur_checked;
              if(checked)
              {
                if(group.maxCount===undefined || matchCount+1<=group.maxCount)
                {
                  let newTags=[...inspOptionalTag,tag];
                  ACT_InspOptionalTag_Update(newTags);
                }
                else if(group.maxCount===1)
                {
                  // PICK-ONE GROUPS REPLACE RATHER THAN REFUSE.
                  //
                  // 檢測等級 and 已設定範圍 allow one tag, and a click on a
                  // second one used to do nothing at all -- no movement, no
                  // message. The operator had to work out for themselves that
                  // the way to change the answer was to unset the old one
                  // first, which is two actions and a guess for what reads as
                  // one choice.
                  //
                  // Only for maxCount 1. Where several are allowed there is no
                  // answer to "which of them did you mean to drop", and
                  // choosing one on the operator's behalf would silently
                  // discard something they set on purpose; those groups still
                  // refuse, which is at least honest.
                  let newTags=inspOptionalTag.filter((t)=>group.tags.indexOf(t)<0);
                  newTags.push(tag);
                  ACT_InspOptionalTag_Update(newTags);
                }
                else
                {
                  //Over size pass
                }
              }
              else
              {
                let newTags=[...inspOptionalTag];
                newTags.splice(idxOf, 1)
                ACT_InspOptionalTag_Update(newTags)
              }

            }}>{tag}</Tag>})
      ]})

    }
    </div>
    <Divider orientation="left" style={newTagFooter ? { margin: '8px 0' } : undefined}></Divider>
    {/* UPWARDS, because the input is at the bottom of the panel: a list that
        opened downwards would open off the end of it. Absolutely positioned so
        it covers the list rather than pushing it, which would move everything
        the operator can see at the moment they are trying to aim at it. */}
    <div style={{ position: 'relative', flex: '0 0 auto' }}>
      {tagBoxOpen ? (
        <div
          // onMouseDown, not onClick: blur fires first and would close the box
          // before the click landed. preventDefault keeps focus in the input,
          // so several tags can be picked in a row without re-opening it.
          onMouseDown={(e)=>e.preventDefault()}
          style={{ position: 'absolute', bottom: '100%', left: 0, right: 0,
                   marginBottom: 6, maxHeight: 230,
                   display: 'flex', flexDirection: 'column',
                   background: '#fff', border: '1px solid #d9d9d9',
                   borderRadius: 4, boxShadow: '0 -4px 14px rgba(0,0,0,0.12)',
                   padding: '6px 8px', zIndex: 20, textAlign: 'left' }}>
          {/* Today is always first and is never a shortcut that has to be
              earned: it is the one tag whose value is known in advance and
              needed on most batches.
              
              Not pinnable, deliberately -- a pin stores a STRING, so pinning
              this would pin 20260917 and hand it to somebody in October. It
              does not need pinning either: it is already at the top, every day.
              
              Hidden once it is on, like every other row here. */}
          {!inspOptionalTag.includes(todayTag()) ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6,
                          flex: '0 0 auto',
                          padding: '0 0 5px', marginBottom: 5,
                          borderBottom: '1px solid #f0f0f0' }}>
              {/* The blue fill is the label. "今天" spelled out beside it was a
                  second way of saying the same thing, on a panel where the
                  whole complaint was wasted space -- the date format and the
                  one coloured tag already say which row this is. */}
              <Tag color="blue" onClick={()=>{ addTags([todayTag()]); setNewTagStr(''); }}
                   style={{ cursor: 'pointer', margin: 0 }}>{todayTag()}</Tag>
            </div>
          ) : null}

          {/* A feature with nothing in it yet looks like a broken one. Say what
              fills it instead of showing an empty box -- this is the first
              thing an operator meets here, and it is the only place the rule
              ("what you type is remembered") is written down. */}
          {shortcutTags.length === 0 ? (
            <div style={{ fontSize: 12, color: '#8c8c8c', lineHeight: 1.7, padding: '2px 0' }}>
              還沒有其他常用標籤。<br/>
              在下面打字加入的標籤會記在這裡，下次點一下就好；<br/>
              點★可以釘選，釘選的永遠排在最前面。
            </div>
          ) : null}
          {/* One row, written once and used by both halves -- the pinned block
              and the scrolling one differ in WHERE they sit, not in what a row
              looks like. */}
          {[['pin', pinnedTags], ['rest', otherTags]].map(([which, list]) => (
            list.length ? (
              <div key={which}
                style={which === 'pin'
                  // Fixed: no scrolling, never squeezed, and a rule under it so
                  // it reads as a section rather than as the first few of a
                  // longer list.
                  ? { flex: '0 0 auto', display: 'flex', flexWrap: 'wrap', gap: '2px 8px',
                      borderBottom: otherTags.length ? '1px solid #f0f0f0' : undefined,
                      paddingBottom: otherTags.length ? 5 : 0,
                      marginBottom: otherTags.length ? 5 : 0 }
                  // Everything else scrolls, and only this part does.
                  : { flex: '1 1 auto', minHeight: 0, overflowY: 'auto',
                      display: 'flex', flexWrap: 'wrap', gap: '2px 8px',
                      alignContent: 'flex-start' }}>
                {list.map((t)=>{
                  const isPin = pinned.includes(t);
                  return (
                    // A CHIP, not a row. These tags are two or three characters
                    // and a row each spent the whole width of the panel on one
                    // of them -- eight tags filled a box that could have held
                    // thirty. inline-flex keeps the star bound to its own tag
                    // while the group wraps like the text it is.
                    <div key={t} style={{ display: 'inline-flex', alignItems: 'center',
                                          gap: 3 }}>
                      {/* The pin is its own target, away from the tag, so
                          reaching for one is never a miss on the other. */}
                      <span onClick={()=>togglePin(t)} title={isPin ? '取消釘選' : '釘選'}
                            style={{ cursor: 'pointer', fontSize: 12, lineHeight: '20px',
                                     color: isPin ? '#faad14' : '#d9d9d9',
                                     flex: '0 0 auto' }}>
                        {isPin ? '★' : '☆'}
                      </span>
                      <Tag onClick={()=>{ addTags([t]); setNewTagStr(''); }}
                           style={{ cursor: 'pointer', margin: 0 }}>{t}</Tag>
                    </div>
                  );
                })}
              </div>
            ) : null
          ))}
        </div>
      ) : null}
    <Input placeholder="新標籤"
      onFocus={()=>setTagBoxOpen(true)}
      onBlur={()=>setTagBoxOpen(false)}
      onChange={(e)=>{
        let newStr=e.target.value;
        //e.target.setSelectionRange(0, newStr.length)
        setNewTagStr(newStr)
      }}
      onPressEnter={(e)=>{
        // setNewTagStr, not this.setState. This is a function component, so
        // `this` is undefined and the call threw a TypeError -- AFTER the
        // dispatch, so the tag was added and the input never cleared. Typing a
        // second tag then appends to the first, which is also how a second
        // margin tag gets past the click handler's maxCount check.
        //
        // Trim and drop empties too: "a,,b " added an empty tag and a tag with
        // a trailing space, and neither matches anything a def carries.
        const newTag = e.target.value.split(",").map((s)=>s.trim()).filter(Boolean);
        if(newTag.length===0){ setNewTagStr(""); return; }
        // Through addTags, so anything typed joins the shortcut list -- that is
        // the whole point: the second time this tag is needed it is one tap.
        addTags(newTag);
        setNewTagStr("");
      }}
      // 80% in the footer: it is the only thing on its row there and a quarter
      // of the panel is a box too small to read a typed tag back out of.
      // width3 elsewhere, where it sits at the end of a wrapped list.
      className={(newTagFooter ? "" : "width3 ")
                 + ((inspOptionalTag.find((str)=>str==newTagStr))?"error":"")}
      style={newTagFooter ? { width: '80%', flex: '0 0 auto' } : undefined}
      allowClear
      value={newTagStr}
      // prefix={<Icon type="tags"/>}
    />
    </div>
    </div>
  
  return returnUI;
}



export function UINSP_UI({UI_INSP_Count=false,UI_INSP_Count_Rate=false,UI_INSP_Count_font_size=25,UI_Speed_Slider=false,UI_detail=false})
{
  
  const dispatch = useDispatch();
  
  const DICT = useSelector(state => state.UIData.DICT);
  const uInsp_API_ID = useSelector(state => state.ConnInfo.uInsp_API_ID);
  
  const uInsp_API_ID_CONN_INFO = usePerifConn(useSelector(state => state.ConnInfo.uInsp_API_ID));

  const ACT_WS_GET_OBJ= (callback)=>callback(getPerifAPI(uInsp_API_ID));

  
  // useEffect(()=>{
  // },[])  

  if(uInsp_API_ID_CONN_INFO===undefined )
  {
    return null;
  }

  let machineStatus = uInsp_API_ID_CONN_INFO.machineStatus;
  let machineSetup = uInsp_API_ID_CONN_INFO.machineSetup;
  if(uInsp_API_ID_CONN_INFO.type!=="WS_CONNECTED" || machineStatus===undefined || machineSetup===undefined )
  {
    return "!!全檢儀器未連線!!";
  }

  function leftFillNum(num, targetLength) {
    return num.toString().padStart(targetLength, 0);
  }

  let res_count=machineStatus.res_count||{OK:0,NG:0,NA:0};

  let error_codes=machineStatus.error_codes||[];
  let len = error_codes.length;
  if(error_codes.length>10)
  {
    error_codes=error_codes.slice(-10);
    
    error_codes=`(${len}):...${error_codes}`
  }
  else
  {
    error_codes=`(${len}):${error_codes}`
  }
  let pulse_hz=machineSetup.pulse_hz||0;

  // console.log(uInsp_API_ID_CONN_INFO);

  let OKColor="#87d068";
  let NGColor="#f50";
  let NAColor="#aaa";

  let tagStyle={
    'fontSize': UI_INSP_Count_font_size,

  }
  // text-align: center; display:block;
  let insp_count=UI_INSP_Count==false?null:
  <>
    <Tag style={tagStyle}
      color={OKColor}>{leftFillNum(res_count.OK,5)}
      </Tag>
    <Tag style={tagStyle}
      color={NGColor}>{leftFillNum(res_count.NG,5)}
    </Tag>
    <Tag style={tagStyle}
      color={NAColor}>{leftFillNum(res_count.NA,5)}
    </Tag>
    </>

  let result_count_rate_recent=uInsp_API_ID_CONN_INFO.result_count_rate_recent||{OK:0,NG:0,NA:0};
  let insp_count_rate=UI_INSP_Count_Rate==false?null:
  <>
    <Tag style={tagStyle}
      color={OKColor}>{result_count_rate_recent.OK.toFixed(1)}
      </Tag>
    <Tag style={tagStyle}
      color={NGColor}>{result_count_rate_recent.NG.toFixed(1)}
    </Tag>
    <Tag style={tagStyle}
      color={NAColor}>{result_count_rate_recent.NA.toFixed(1)}
    </Tag>
  </>


  let PulseHz2RPM=60.0/(2400*16);
  
  let defaultRPM=0;
  let default_pulse_hz=0;
  if(typeof uInsp_API_ID_CONN_INFO.default_pulse_hz === 'number')
  {
    default_pulse_hz=uInsp_API_ID_CONN_INFO.default_pulse_hz;
    defaultRPM = Math.round(10*default_pulse_hz*PulseHz2RPM)/10.0;
  }
  let curRPM=Math.round(10*pulse_hz*PulseHz2RPM)/10.0;
  const marks = {

    30:"30"
  };
  
  marks[curRPM+""]=curRPM;
  marks[defaultRPM+""]=">"+defaultRPM+"<";

  let SpeedSlider=UI_Speed_Slider==false?null:
  <>
    <br/>
    <Slider key="speedSlider"
      min={0}
      max={30}
      marks={marks}
      onChange={(rpm) => {
        ACT_WS_GET_OBJ((api)=>{
          api.machineSetupUpdate({pulse_hz:Math.round(rpm/PulseHz2RPM)});
        })
      }}
      value={curRPM}
      step={0.1}
    />
  </>
  let detailSetup=UI_detail==false?null:<>
    <Divider/>
    <div style={{ height: "auto" }}>
      
      <Button.Group key="GGGG">
        <Button
          icon={<BulbOutlined />}
            key="L_ON"
            onClick={() =>
              ACT_WS_GET_OBJ((api)=>{
                api.send({type: "MISC/BACK_LIGHT/ON"},
                (ret)=>{
                },(e)=>console.log(e));
              })
            }>
            ON
        </Button>

        <Button
          key="L_OFF"
          onClick={() =>
            ACT_WS_GET_OBJ((api)=>{
              api.send({type: "MISC/BACK_LIGHT/OFF"},
              (ret)=>{console.log(ret)},(e)=>console.log(e));
            })
          }>OFF
        </Button>

        <Button
          icon={<SaveOutlined/>}
          key="SaveToFile"
          onClick={() => {


            ACT_WS_GET_OBJ((api)=>{
              api.saveMachineSetupIntoFile();
            })



            
          }}>{dictLookUp("save_machine_setting", DICT)}</Button>


      </Button.Group>


      <Button.Group key="MISC_BB">

        <Button
          icon={<ReloadOutlined />}
          key="res_count_clear"
          onClick={() =>
            ACT_WS_GET_OBJ((api)=>{
              api.send({type: "res_count_clear"},
              (ret)=>{console.log(ret)},(e)=>console.log(e));
            })
          }>{dictLookUp("RESET_INSPECTION_COUNTER", DICT)}
      </Button>

      </Button.Group>



      <Divider orientation="left" key="ERROR">{dictLookUp("ERROR_INFO", DICT)}</Divider>

      <Button.Group key="ERRORG">
        <Button
          key="error_get"
          onClick={() =>{
          }}>
          {dictLookUp("ERROR_CODES", DICT)}:{error_codes}
        </Button>

        <Button
          key="error_clear"
          onClick={() =>
            

            ACT_WS_GET_OBJ((api)=>{
              api.send({type: "error_clear"})
            })
          }>{dictLookUp("ERROR_CLEAR", DICT)}
        </Button>


        <Button
          key="speed_set"
          onClick={() => {
            ACT_WS_GET_OBJ((api)=>{
              api.machineSetupUpdate({pulse_hz: default_pulse_hz});
            })
          }
          }>{dictLookUp("SET_DEFAULT_RPM", DICT)}:{defaultRPM}
      </Button>
      </Button.Group>


      <Divider orientation="left">{dictLookUp("uInsp_ACTION_TRIGGER_TIMING", DICT)}</Divider>

      

      檢測延遲:{uInsp_API_ID_CONN_INFO.machineStatus.latency} pulses

      <br/>

      偵測反向:
      <Switch checked={(uInsp_API_ID_CONN_INFO.machineSetup.senseInv==true)}
      onChange={(checked)=>
        {
          
          ACT_WS_GET_OBJ((api)=>{
            api.machineSetupUpdate({senseInv:checked});
          })
        }
      } 
      />
      <br/>


      預設不噴氣{machineSetup.mode}:
      <Switch checked={(machineSetup.mode==="TEST_NO_BLOW")}
      onChange={(checked)=>
        {
          
          ACT_WS_GET_OBJ((api)=>{
            api.machineSetupUpdate({mode:checked?"TEST_NO_BLOW":"NORMAL"});
          })
        }
      } 
      />
      <br/>
  
      {


        (machineSetup.state_pulseOffset === undefined)?null:
        machineSetup.state_pulseOffset.map((pulseC, idx) =>
          <InputNumber value={pulseC} size="small" key={"poff" + idx} onChange={(value) => {
            let state_pulseOffset = dclone(machineSetup.state_pulseOffset);
            


            //[0,55,56,57,58,59] =(idx:3 set 59)=> [0,55,56,59,58,59]
            //push F => [0,55,56,59,60,61]

            //[0,55,56,57,58,59] =(idx:3 set 50)=> [0,55,56,50,58,59]
            //push B => [0,48,49,50,58,59]

            // state_pulseOffset[idx] = value;
            state_pulseOffset.forEach((v,_idx)=>{
              let tarOffset=value+(_idx-idx)*1;
              if(_idx==idx)
              {
                state_pulseOffset[_idx] = tarOffset;
              }
              else if(_idx<idx)//push back
              {
                if(state_pulseOffset[_idx]>tarOffset)
                  state_pulseOffset[_idx]=tarOffset;
              }
              else//push forward
              {
                if(state_pulseOffset[_idx]<tarOffset)
                  state_pulseOffset[_idx]=tarOffset;
              }
            });

            ACT_WS_GET_OBJ((api)=>{
              api.machineSetupUpdate({state_pulseOffset});
            })

          }} />)
      }
      <br/>
      最大觸發頻率:
      <InputNumber value={uInsp_API_ID_CONN_INFO.machineSetup.maxFrameRate} size="small" key={"maxFrameRate"} 
      onChange={(value) => {
            ACT_WS_GET_OBJ((api)=>{
              api.machineSetupUpdate({maxFrameRate:value});
            })
      }} />Hz
    


    <Divider orientation="left">{dictLookUp("TEST_MODE", DICT)}</Divider>
      <Button.Group key="MODE_G">
        <Button
          key="TEST_INC"
          onClick={() =>
            ACT_WS_GET_OBJ((api)=>{ api.send({type: "mode_set", mode: "TEST_INC"})})

          }>{dictLookUp("TEST_MODE_INC", DICT)}
        </Button> 

        <Button
          key="TEST_NO_BLOW"
          onClick={() =>
            ACT_WS_GET_OBJ((api)=>{ api.send({type: "mode_set", mode: "TEST_NO_BLOW"})})

          }>{dictLookUp("TEST_MODE_NO_BLOW", DICT)}
        </Button> 

        <Button
          key="MODE:TEST"
          onClick={() =>
            ACT_WS_GET_OBJ((api)=>{ api.send({type: "mode_set", mode: "TEST_ALTER_BLOW"})})

          }>{dictLookUp("TEST_MODE_ALTER_BLOW", DICT)}
        </Button>
        <Button
          key="MODE:NORMAL"
          onClick={() =>
            ACT_WS_GET_OBJ((api)=>{ api.send({type: "mode_set", mode: "NORMAL"})})
          }>{dictLookUp("TEST_MODE_NORMAL", DICT)}
        </Button>

        {/* <Button type="danger" key="Disconnect uInsp"
          icon={<DisconnectOutlined/>}
          onClick={() => {
            new Promise((resolve, reject) => {
              this.props.ACT_WS_SEND_CORE_BPG( "PD", 0,
                {},
                undefined, { resolve, reject });
              //setTimeout(()=>reject("Timeout"),1000)
            })
              .then((data) => {
              })
              .catch((err) => {
              })
            }}>{dictLookUp("TEST_MODE_DISCONNECT", DICT)}</Button> */}


      </Button.Group> 
    
    </div>
    
    uInsp: v{uInsp_API_ID_CONN_INFO.machineSetup.ver}
  </>


  return <>
    {insp_count}
    {insp_count_rate}
    {SpeedSlider}
    {detailSetup}
  </>

  // console.log(JSON.stringify(uInsp_API_ID_CONN_INFO.machineSetup,null,2));
  // console.log(JSON.stringify(uInsp_API_ID_CONN_INFO.machineStatus,null,2));

  return <>
    <Button 
      onClick={()=>{
        ACT_WS_GET_OBJ((api)=>{
          api.machineSetupUpdate({pulse_hz:0});
        })

      }}>
        Set 0
    </Button>
    
    <Button 
      onClick={()=>{

        ACT_WS_GET_OBJ((api)=>{
          
          api.machineSetupUpdate({pulse_hz:10000});
        })
      }}>
        Set 10000
    </Button>
  </>
}


export function SLID_UI({SIMPLE_CTRL_UI=false,UI_EM_STOP_BRIF_INFO_UI=false,UI_EM_STOP_UI=false,on_EM_STOP_state_change=_=>_})
{
  
  let _this= useRef({}).current;
  const dispatch = useDispatch();
  
  const DICT = useSelector(state => state.UIData.DICT);
  const SLID_API_ID = useSelector(state => state.ConnInfo.SLID_API_ID);
  
  const SLID_API_ID_CONN_INFO = usePerifConn(useSelector(state => state.ConnInfo.SLID_API_ID));

  const ACT_WS_GET_OBJ= (callback)=>callback(getPerifAPI(SLID_API_ID));
  const ACT_StatInfo_Clear= (callback)=>dispatch(UIAct.EV_StatInfo_Clear());
  let machineSetup=SLID_API_ID_CONN_INFO.machineSetup;


  // const reportStatisticState = useSelector(state => state.UIData.edit_info.reportStatisticState);

  const [statisticValue, set_statisticValue] = useState(undefined);
  const [SLID_api, set_SLID_api] = useState(undefined);
  const [_UPDATE_, set_update] = useState(0);
  const [commDiag, setCommDiag] = useState(null);   // peripheral comm-latency probe result
  // WHICH FIRMWARE IS ON THIS BOARD.
  //
  // undefined = not asked yet, {loading} = asking, {git,build} = it said,
  // {legacy:true} = it did not, which is itself the answer: get_fw_version was
  // added to the SLID firmware on 2026-12-08, so silence means older than that
  // and the build can only be known from flashing records.
  //
  // Three seconds, not the 15s default: a board that is going to answer
  // answers in milliseconds, and the whole point of asking is to not leave the
  // operator looking at a blank line while a timeout runs down.
  const [fwInfo, setFwInfo] = useState(undefined);
  const queryFw = () => {
    setFwInfo({ loading:true });
    ACT_WS_GET_OBJ((api)=>{
      if(!api || typeof api.getFwVersion!=="function"){
        setFwInfo({ error:"getFwVersion unavailable on this peripheral" }); return;
      }
      Promise.resolve(api.getFwVersion(3000))
        .then((r)=>{
          const git = r && (r.git || (r.data && r.data.git));
          const build = r && (r.build || (r.data && r.data.build));
          const rev = r && (r.rev || (r.data && r.data.rev));
          if(git) setFwInfo({ git, build, rev });
          else    setFwInfo({ legacy:true });   // answered, but without the keys
        })
        .catch(()=> setFwInfo({ legacy:true })); // no reply = too old to say
    });
  };

  // Run the round-trip latency probe against the peripheral and surface the
  // stats in the modal, so field comm-delay can be measured + reported.
  const runCommDiag = (n=20) => {
    setCommDiag({ running:true, i:0, total:n, last:undefined });
    ACT_WS_GET_OBJ((api)=>{
      if(!api || typeof api.diagnoseComm!=="function"){ setCommDiag({ error:"diagnoseComm unavailable on this peripheral" }); return; }
      api.diagnoseComm(n,(u)=>{
        if(u.done) setCommDiag({ running:false, ...u });
        else       setCommDiag({ running:true, i:u.i, total:u.total, last:u.last, timeout:u.timeout, error:u.error });
      });
    });
  };
 
  useEffect(()=>{//auto update
      function getRandomInt(max) {
        return Math.floor(Math.random() * max);
      }
      let _key=_this.api_cb_key=getRandomInt(1000000);
      ACT_WS_GET_OBJ(api=>{
        set_SLID_api(api);
        while(api.checkInfoListenerKeyUsed(_key))
        {
          _key=_this.api_cb_key=getRandomInt(1000000);
        }
        log.debug("[slid-api-list-add]", _key);

        api.checkInfoListenerAdd(_key,(api,report_stat)=>{
          // console.log(api,report_stat);
          // if(api.is_in_EM_STOP!=_this.is_in_EM_STOP)
          
          // console.log(">>>List CALL:",_key);
          {
            on_EM_STOP_state_change(api,report_stat)
            _this.is_in_EM_STOP=api.is_in_EM_STOP;
          }
          set_statisticValue({...report_stat.statisticValue})

        },true)
      })
      return ()=>{
        
        log.debug("[slid-api-list-remove]", _key);
        ACT_WS_GET_OBJ(api=>{
          api.checkInfoListenerRemove(_key)
          _this.api_cb_key=undefined;
        })
      }
  },[])

  // Asked once when the peripheral becomes available, and again only when the
  // operator presses the button -- it is a constant for as long as the board
  // is powered, so polling it would be noise on a link that carries verdicts.
  useEffect(()=>{ if(SLID_api!==undefined && fwInfo===undefined) queryFw(); },[SLID_api]);

  function update_EM_Stop_Rule(rulelet)
  {

    ACT_WS_GET_OBJ(api=>{
      api.update_EM_STOP_RULE(rulelet)
      
    })
    set_update(_UPDATE_+1);
  }

  let _UI_EM_STOP_BRIF_INFO_UI=null;
  if(UI_EM_STOP_BRIF_INFO_UI && SLID_api!==undefined)
  {
    _UI_EM_STOP_BRIF_INFO_UI=<>{SLID_api.EM_STOP_src_list}</>
  }


  let _UI_EM_STOP_UI=null;
  if(UI_EM_STOP_UI && statisticValue!==undefined && SLID_api!==undefined)
  {
    // let dddd=[
    //   "no_obj_detected_time_max_ms",
    //   "CNG_Max",
    //   "consecutive_CNG_Max",
    //   "fuzzy_consecutive_CNG_Max",

    //   "SNG_Max",
    //   "consecutive_SNG_Max",
    //   "fuzzy_consecutive_SNG_Max",


    // ].map(k=>SLID_api.EM_STOP_Rule[k]+"  ")

    // I know hooks shouldnt be in the middle of the logic branch, but as long as the props flag keeps the same it's fine
    
    let sp_info_obj=[
      "CNG_count",
      "consecutive_CNG_count",
      "fuzzy_consecutive_CNG_count",


      "SNG_count",
      "consecutive_SNG_count",
      "fuzzy_consecutive_SNG_count",

    ].reduce((obj,key)=>{
      obj[key]=statisticValue.measureList.map(mea=>mea.statistic.sp[key])
      return obj;
    },{})

    // Math.max() of NOTHING is -Infinity, and it was going straight into the
    // table. Before the first def is loaded, or right after the statistics are
    // cleared, measureList is empty and every "測量資訊" cell read -Infinity --
    // which an operator reads as a fault in the machine rather than as "no data
    // yet".
    //
    // The counts themselves already respect the MACHINE's level: statReducer_sp
    // (spcStats.js) returns early for a measurement whose quality_essential is
    // false, which is what a rankN tag folds. So nothing the machine is not
    // judging on can reach these numbers, or stop the line. The viewing slider
    // is a different thing and correctly does not enter into it -- which does
    // mean a cell here can count a measurement the operator's current level
    // hides, so the column says how many measurements are behind the number.
    const peak = (arr) => (arr && arr.length ? Math.max(...arr) : '—');
    const measuredCount = statisticValue.measureList.filter(
      (mea) => mea.quality_essential !== false).length;
    
    // let spInfoUI=


    // console.log(reportStatisticState,SLID_api);


    

    const dataSource = [
      {
        SEC:"無檢測時長(分鐘)",
        SEC_SRC:"no_obj_detected_time_ms",
        SETUP: <><InputNumber 
          value={(SLID_api.EM_STOP_Rule.no_obj_detected_time_max_ms/1000/60).toFixed(2)} 
          onChange={(value) => update_EM_Stop_Rule({no_obj_detected_time_max_ms:value*1000*60})}/>
          </>,
        INSP:  (SLID_api.no_obj_detected_time_ms/1000/60).toFixed(2),
      },
      {
        SEC:"無可檢時長(分鐘)",
        SEC_SRC:"no_ava_detected_time_ms",
        SETUP: <><InputNumber 
          value={(SLID_api.EM_STOP_Rule.no_ava_detected_time_max_ms/1000/60).toFixed(2)} 
          onChange={(value) => update_EM_Stop_Rule({no_ava_detected_time_max_ms:value*1000*60})}/>
          </>,
        INSP:  (SLID_api.no_ava_detected_time_ms/1000/60).toFixed(2),
      },
      {
        SEC: '總規格NG數',
        SEC_SRC:"SNG_count",
        SETUP: <InputNumber value={SLID_api.EM_STOP_Rule.SNG_Max} onChange={(value) => update_EM_Stop_Rule({SNG_Max:value})}/>,
        INSP: peak(sp_info_obj.SNG_count),
      },
      {
        SEC: '連續規格NG數',
        SEC_SRC:"consecutive_SNG_count",
        SETUP: <InputNumber value={SLID_api.EM_STOP_Rule.consecutive_SNG_Max}  onChange={(value) => update_EM_Stop_Rule({consecutive_SNG_Max:value})}/>,
        INSP: peak(sp_info_obj.consecutive_SNG_count),
      },
      {
        SEC: '模糊連續規格NG數',
        SEC_SRC:"fuzzy_consecutive_SNG_count",
        SETUP: <InputNumber value={SLID_api.EM_STOP_Rule.fuzzy_consecutive_SNG_Max}  onChange={(value) => update_EM_Stop_Rule({fuzzy_consecutive_SNG_Max:value})}/>,
        INSP: peak(sp_info_obj.fuzzy_consecutive_SNG_count),
      },
      {
        SEC: '總管制NG數',
        SEC_SRC:"CNG_count",
        SETUP: <InputNumber value={SLID_api.EM_STOP_Rule.CNG_Max}  onChange={(value) => update_EM_Stop_Rule({CNG_Max:value})}/>,
        INSP: peak(sp_info_obj.CNG_count),
      },
      {
        SEC: '連續管制NG數',
        SEC_SRC:"consecutive_CNG_count",
        SETUP: <InputNumber value={SLID_api.EM_STOP_Rule.consecutive_CNG_Max}  onChange={(value) => update_EM_Stop_Rule({consecutive_CNG_Max:value})}/>,
        INSP: peak(sp_info_obj.consecutive_CNG_count),
      },
      {
        SEC: '模糊連續管制NG數',
        SEC_SRC:"fuzzy_consecutive_CNG_count",
        SETUP: <InputNumber value={SLID_api.EM_STOP_Rule.fuzzy_consecutive_CNG_Max}  onChange={(value) => update_EM_Stop_Rule({fuzzy_consecutive_CNG_Max:value})}/>,
        INSP: peak(sp_info_obj.fuzzy_consecutive_CNG_count),
      },
    ];

    dataSource.forEach(dat=>{
      dat.SEC=<Tag style={{ 'fontSize': 15 }}  color={SLID_api.EM_STOP_src_list.includes(dat.SEC_SRC)?"red":undefined}>{dat.SEC}</Tag>
    })



    const columns = [
      {
        title: '類別',
        dataIndex: 'SEC',
      },
      {
        title: '設定 (0為不使用)',
        dataIndex: 'SETUP',
      },
      {
        // The count is here because the number beside it is a max over every
        // measurement the MACHINE judges -- which is not the same set as the
        // one the viewing level is showing. Without it, a peak from a
        // measurement currently hidden looks like it came from nowhere.
        title: '測量資訊（' + measuredCount + ' 項判定中）',
        dataIndex: 'INSP',
      },
    ];


    let isInEM_STOP=GetObjElement(SLID_api.EM_STOP_src_list,[0])!==undefined;


    _UI_EM_STOP_UI=<>
      {/* One name for one feature. The indicator on the inspection screen
          called this 坡檢停機 and this panel called it 檢驗NG停機, so the
          switch an operator was told to check and the lamp they were looking
          at did not share a word. 檢驗停機 covers both what it watches: NG
          counts AND the two no-detection timeouts, which are not NG at all. */}
      檢驗停機功能:
      <Switch checked={(SLID_api.EM_STOP_Rule.enable_EM_STOP)}
        onChange={(checked)=>
          {
            update_EM_Stop_Rule({enable_EM_STOP:checked})
          }
        } 
      />
      {/* {SLID_api.EM_STOP_Rule.enable_EM_STOP==false?null: */}
      <>
        <Divider/>
        <Button key="opt SLID" icon={isInEM_STOP?<WarningOutlined/>:undefined} size="large" className={(isInEM_STOP)?"Emergency_Blink":""}
        onClick={()=>{
          ACT_WS_GET_OBJ(api=>{
            api.clear_EM_STOP_state()
          })
          ACT_StatInfo_Clear()}} >
          {isInEM_STOP?"*******":null}重置停機資訊 {isInEM_STOP?"*******":null}
        </Button>
        <Table dataSource={dataSource} columns={columns} />
        <pre>
        ＊模糊連續NG數- 為防止單獨OK檢測破壞"連續NG數"的累積 <br/>
                      因此"模糊連續NG數"會在連續OK{'>'}5次後 才會進行重置<br/>
        例如 <br/>
        O O O O O X O (連續NG數:0 模糊連續NG數:1)<br/>
        X X O O O O X (連續NG數:1 模糊連續NG數:3)<br/>
        X O O O O O X (連續NG數:1 模糊連續NG數:1)<br/>
        X O X O X O X (連續NG數:1 模糊連續NG數:4)<br/>
        </pre>

      </>
      {/* } */}
    </>

  }
  // THE BOARD'S OWN SETTINGS, EDITABLE.
  //
  // They were drawn as JSON.stringify into a <pre>: readable, and nothing
  // else. set_setup has always existed and machineSetupUpdate() was already
  // written -- it sat in this file inside a COMMENTED-OUT test button -- so
  // the eight timings that decide when this machine fires its camera and its
  // backlight could be seen and not changed. Changing them meant editing the
  // machine's file by hand.
  //
  // Values come from get_setup and nowhere else, and after a write the board
  // is asked again: the panel shows what the board says, never what was typed
  // into it. A field that silently keeps a rejected value is worse than no
  // field, because it reads as confirmation.
  const SLID_SETUP_FIELDS = [
    { k:'cam_trig_delay',      label:'相機觸發延遲', unit:'×10us', hint:'物件被偵測到之後,等多久才觸發相機' },
    { k:'flash_trig_delay',    label:'背光觸發延遲', unit:'×10us' },
    { k:'flash_time',          label:'背光持續',     unit:'×10us' },
    { k:'pulse_sep_min',       label:'脈衝最小間隔', unit:'×10us', hint:'比這更近的兩次觸發視為同一個物件' },
    { k:'pulse_width_min',     label:'脈衝寬度下限', unit:'×10us' },
    { k:'pulse_width_max',     label:'脈衝寬度上限', unit:'×10us' },
    { k:'pulse_debounce_high', label:'去彈跳 高',    unit:'×10us' },
    { k:'pulse_debounce_low',  label:'去彈跳 低',    unit:'×10us' },
  ];
  const SLID_PIN_FIELDS = [
    { k:'O_CameraPin_PIN', label:'相機',     pol:'O_CameraPin_ON' },
    { k:'O_BackLight_PIN', label:'背光',     pol:'O_BackLight_ON' },
    { k:'O_EM_STOP_PIN',   label:'急停',     pol:'O_EM_STOP_ON' },
    { k:'I_gate1Pin_PIN',  label:'閘門輸入', pol:'I_gate1Pin_ON', mode:'I_gate1Pin_MODE' },
  ];
  // The Arduino pinMode constants, and only the ones that make sense for an
  // INPUT. OUTPUT (0x03) is deliberately absent: setting the gate input to an
  // output has no legitimate use and is a foot-gun on a machine whose sensor
  // is wired to it.
  const GATE_MODES = [
    { v:0x01, label:'INPUT' },
    { v:0x05, label:'INPUT_PULLUP' },
    { v:0x09, label:'INPUT_PULLDOWN' },
  ];

  // MANUAL SHOT: backlight on, trigger, backlight off.
  //
  // SEQUENCED, not three sends in a row. The original (commented out in this
  // file) fired all three without waiting, which only works if nothing ever
  // reorders or drops one -- and the point of the shot is that the backlight
  // is ON while the camera exposes. Awaiting each makes that true by
  // construction instead of by luck.
  //
  // The backlight is turned off in a finally: a failed trigger must not leave
  // it burning.
  const [shotBusy, setShotBusy] = useState(false);
  const [shotErr,  setShotErr]  = useState(null);
  const manualShot = () => {
    setShotBusy(true); setShotErr(null);
    ACT_WS_GET_OBJ(async (api)=>{
      if(!api){ setShotErr('裝置未連線'); setShotBusy(false); return; }
      try {
        await api.sendP({ type:'BL_ON' },  3000);
        await api.sendP({ type:'Cam_Trigger' }, 3000);
      } catch(e) {
        setShotErr(String(e));
      } finally {
        try { await api.sendP({ type:'BL_OFF' }, 3000); } catch(e2) { /* said below */ }
        setShotBusy(false);
      }
    });
  };

  // IS THE SENSOR SEEING ANYTHING.
  //
  // Polled only while the control panel is mounted, which is the bring-up
  // view -- this is the screen somebody is looking at when the question is
  // "does the gate input actually move". One small read-only command a
  // second, the same cadence the link already runs PING at.
  //
  // An older firmware does not know get_running_stat and does not answer; that
  // is not a fault, it is "this board predates it", exactly as with the
  // version query.
  const [stat, setStat] = useState(undefined);
  useEffect(()=>{
    if(!SIMPLE_CTRL_UI || SLID_api===undefined) return;
    let alive = true;
    const tick = () => {
      if(!alive) return;
      ACT_WS_GET_OBJ((api)=>{
        if(!api || typeof api.sendP!=="function") return;
        api.sendP({ type:'get_running_stat' }, 2500)
          .then((r)=>{ if(alive) setStat(r && r.gate ? r : { legacy:true }); })
          .catch(()=>{ if(alive) setStat({ legacy:true }); });
      });
    };
    tick();
    const h = window.setInterval(tick, 1000);
    return ()=>{ alive=false; window.clearInterval(h); };
  },[SIMPLE_CTRL_UI, SLID_api]);

  const lvl = (v) => v===undefined ? '—' : (v ? '1' : '0');
  const _STAT_UI = (!SIMPLE_CTRL_UI || stat===undefined) ? null : (
    <div data-testid="slid-running-stat" style={{ fontSize:12, marginTop:8 }}>
      <b>即時狀態</b>
      {stat.legacy
        ? <span style={{ marginLeft:8 }}><Tag color="orange">舊韌體</Tag>不回報即時狀態</span>
        : <div data-gate-accept={stat.gate.accept}
               data-gate-ng={stat.gate.width_ng} data-gate-skip={stat.gate.skip}
               data-di-gate={stat.di && stat.di.gate1}>
            <div>
              閘門輸入 <code>{lvl(stat.di && stat.di.gate1)}</code>
              {stat.di && stat.di.gate1_active
                ? <Tag color="green" style={{ marginLeft:4 }}>有效</Tag>
                : <Tag style={{ marginLeft:4 }}>無</Tag>}
              <span style={{ marginLeft:12, color:'#888' }}>
                輸出 相機 <code>{lvl(stat['do'] && stat['do'].cam)}</code>
                {'  '}背光 <code>{lvl(stat['do'] && stat['do'].backlight)}</code>
                {'  '}急停 <code>{lvl(stat['do'] && stat['do'].em_stop)}</code>
              </span>
            </div>
            {/* The three outcomes, together, because which one is climbing is
                the diagnosis. Nothing moving at all means the sensor is not
                being seen; width_ng climbing means it IS seen and the width
                thresholds reject it; skip climbing means two parts are being
                read as one. */}
            <div>
              接受 <b>{stat.gate.accept}</b>
              <span style={{ marginLeft:10 }}>寬度不符 <b>{stat.gate.width_ng}</b></span>
              <span style={{ marginLeft:10 }}>間隔太近 <b>{stat.gate.skip}</b></span>
              <span style={{ marginLeft:10, color:'#888' }}>
                運行 {Math.floor((stat.up_ms||0)/60000)} 分
              </span>
            </div>
          </div>}
    </div>
  );

  const [setupEdit, setSetupEdit] = useState({});   // k -> pending value
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupErr,  setSetupErr]  = useState(null);
  const setupDirty = Object.keys(setupEdit).length > 0;

  const applySetup = () => {
    if(!setupDirty) return;
    setSetupBusy(true); setSetupErr(null);
    const patch = { ...setupEdit };
    ACT_WS_GET_OBJ((api)=>{
      if(!api){ setSetupBusy(false); setSetupErr('裝置未連線'); return; }
      try { api.machineSetupUpdate(patch); } catch(e){ setSetupErr(String(e)); setSetupBusy(false); return; }
      // Ask the board what it ended up with. machineSetupUpdate acks, which is
      // not the same as "every key landed" -- JSON_SETIF_ABLE on the firmware
      // side silently ignores a key whose TYPE does not match, so an ack can
      // cover a value that was never applied.
      setTimeout(()=>{
        ACT_WS_GET_OBJ((a2)=>{ if(a2 && typeof a2.refreshSetup==='function') a2.refreshSetup(); });
        setSetupEdit({}); setSetupBusy(false); set_update(u=>u+1);
      }, 300);
    });
  };

  const setupVal = (k) => (setupEdit[k] !== undefined ? setupEdit[k]
                           : (machineSetup ? machineSetup[k] : undefined));
  const _SETUP_UI = (
    <div data-testid="slid-setup-editor" style={{ marginTop:8 }}>
      <b style={{ fontSize:12 }}>板端設定</b>
      {machineSetup===undefined
        ? <div style={{ fontSize:12, color:'#888' }}>尚未讀到板端設定</div>
        : <>
          <table style={{ fontSize:12, borderCollapse:'collapse' }}><tbody>
            {SLID_SETUP_FIELDS.map((f)=>(
              <tr key={f.k} title={f.hint||''}>
                <td style={{ padding:'1px 6px 1px 0', whiteSpace:'nowrap' }}>{f.label}</td>
                <td style={{ padding:'1px 4px' }}>
                  <InputNumber size="small" style={{ width:96 }}
                    data-testid={'slid-setup-'+f.k}
                    value={setupVal(f.k)}
                    onChange={(v)=>setSetupEdit((e)=>({ ...e, [f.k]: v }))} />
                </td>
                <td style={{ padding:'1px 4px', color:'#888' }}>{f.unit}</td>
                {/* What the BOARD says, kept beside the box while it differs,
                    so an unapplied edit can never be mistaken for the setting
                    that is in effect. */}
                <td style={{ padding:'1px 4px', color:'#c60' }}>
                  {setupEdit[f.k]!==undefined && setupEdit[f.k]!==machineSetup[f.k]
                    ? ('板上 ' + machineSetup[f.k]) : ''}
                </td>
              </tr>
            ))}
          </tbody></table>

          {/* COLLAPSED, deliberately.
              Changing which GPIO drives the backlight is not the same order of
              action as nudging a timing, and it should not be one tap away on
              a machine that is running. It was not reachable at all before --
              the only way to set these was to edit the machine's file by hand
              -- but "reachable" and "right there" are different things. */}
          <details data-testid="slid-pin-editor" style={{ marginTop:6, fontSize:12 }}>
            <summary style={{ cursor:'pointer' }}>
              腳位與極性(進階)
              {machineSetup['O_CameraPin_PIN']===undefined
                ? <Tag color="orange" style={{ marginLeft:6 }}>舊韌體不回報腳位</Tag>
                : <span style={{ color:'#888', marginLeft:6 }}>
                    {SLID_PIN_FIELDS.map((f)=>machineSetup[f.k]).join(' / ')}
                  </span>}
            </summary>
            <div style={{ color:'#c60', margin:'4px 0' }}>
              改這裡會立刻改變板子驅動哪一支腳。產線運轉中不要動。
            </div>
            <table style={{ fontSize:12, borderCollapse:'collapse' }}><tbody>
              {SLID_PIN_FIELDS.map((f)=>(
                <tr key={f.k}>
                  <td style={{ padding:'1px 6px 1px 0', whiteSpace:'nowrap' }}>{f.label}</td>
                  <td style={{ padding:'1px 4px' }}>
                    GPIO <InputNumber size="small" style={{ width:70 }}
                      data-testid={'slid-pin-'+f.k}
                      value={setupVal(f.k)}
                      onChange={(v)=>setSetupEdit((e)=>({ ...e, [f.k]: v }))} />
                  </td>
                  <td style={{ padding:'1px 10px' }}>
                    {/* A Switch, because the firmware takes these as bool and
                        JSON_SETIF_ABLE ignores a key whose TYPE does not match
                        -- silently, with a successful ack. Sending 1/0 here
                        would report success and change nothing. */}
                    <Switch size="small"
                      data-testid={'slid-pol-'+f.pol}
                      checked={setupVal(f.pol)===true}
                      onChange={(v)=>setSetupEdit((e)=>({ ...e, [f.pol]: !!v }))} />
                    <span style={{ marginLeft:4, color:'#888' }}>
                      {setupVal(f.pol) ? '高有效' : '低有效'}
                    </span>
                  </td>
                  <td style={{ padding:'1px 4px' }}>
                    {f.mode ? <>pinMode{' '}
                      <select data-testid={'slid-mode-'+f.mode}
                        value={setupVal(f.mode) === undefined ? '' : setupVal(f.mode)}
                        onChange={(e)=>setSetupEdit((ed)=>({ ...ed, [f.mode]: Number(e.target.value) }))}>
                        {setupVal(f.mode)===undefined ? <option value="">—</option> : null}
                        {GATE_MODES.map((m)=><option key={m.v} value={m.v}>{m.label}</option>)}
                      </select></> : null}
                  </td>
                  <td style={{ padding:'1px 4px', color:'#c60' }}>
                    {setupEdit[f.k]!==undefined && setupEdit[f.k]!==machineSetup[f.k]
                      ? ('板上 ' + machineSetup[f.k]) : ''}
                  </td>
                </tr>
              ))}
            </tbody></table>
          </details>

          <div style={{ marginTop:6 }}>
            <Button size="small" type="primary" disabled={!setupDirty} loading={setupBusy}
              data-testid="slid-setup-apply" onClick={applySetup}>套用</Button>
            <Button size="small" disabled={!setupDirty} style={{ marginLeft:6 }}
              data-testid="slid-setup-revert" onClick={()=>setSetupEdit({})}>還原</Button>
            {setupErr ? <span style={{ color:'#c33', marginLeft:8 }}>{setupErr}</span> : null}
            <span style={{ color:'#888', marginLeft:8 }}>
              套用只改板子的 RAM;SLID 沒有任何持久化,斷電就回預設,要留住請按 SaveToFile
            </span>
          </div>
        </>}
    </div>
  );

  // Shown FIRST, because it is the thing that decides whether anything else on
  // this panel is describing the firmware you think it is.
  const _FW_INFO_UI = (
    <div data-testid="slid-fw-info"
         data-git={fwInfo && fwInfo.git}
         data-legacy={fwInfo && fwInfo.legacy ? "1" : undefined}
         style={{ fontSize:12, marginBottom:6 }}>
      {fwInfo===undefined || (fwInfo && fwInfo.loading)
        ? <span style={{ color:'#888' }}>韌體版本查詢中…</span>
        : fwInfo.git
          ? <span>
              韌體 {fwInfo.rev ? <b>{fwInfo.rev}</b> : null} <code>{fwInfo.git}</code>
              {fwInfo.build ? <span style={{ color:'#888' }}>{"  建置 " + fwInfo.build}</span> : null}
              {/* A dirty build is NOT the commit it names, so it must not be
                  read as one -- the whole value of the hash is that it can be
                  looked up. */}
              {String(fwInfo.git).endsWith('-dirty')
                ? <Tag color="orange" style={{ marginLeft:6 }}>未提交的改動,不等於這個 commit</Tag>
                : null}
            </span>
          : fwInfo.legacy
            ? <span>
                <Tag color="orange">舊韌體</Tag>
                答不出版本(版本查詢 2026-12-08 才加入)—— 板子上是哪一版只能看燒錄紀錄
              </span>
            : <span style={{ color:'#c33' }}>{"韌體版本查詢失敗: " + fwInfo.error}</span>}
      <Button size="small" type="link" data-testid="slid-fw-refresh"
        onClick={queryFw} style={{ padding:'0 4px' }}>重新查詢</Button>
    </div>
  );

  let _SIMPLE_CTRL_UI=SIMPLE_CTRL_UI==false?null:
  <>
    {_FW_INFO_UI}
    {_STAT_UI}
    {/* <Button
      icon={<BulbOutlined />}
        key="Pin2_OUTPUT"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"PIN_CONF","pin":2,"mode":1},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
        pin2 OUTPUT
    </Button> */}

    
    <Button
        data-testid="slid-bl-on"
        icon={<BulbOutlined />}
        key="ON"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            // api.send({"type":"PIN_CONF","pin":2,"output":1},
            
            log.debug("[bl-on]");
            api.send({"type":"BL_ON"},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
        ON
    </Button>

    
    <Button
        data-testid="slid-bl-off"
        key="OFF"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"BL_OFF"},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
       OFF
    </Button>

    {"  "}
    <Button
        data-testid="slid-em-stop"
        icon={<WarningOutlined />}
        key="EM_STOP"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            // api.send({"type":"PIN_CONF","pin":2,"output":1},
            api.trigger_EM_STOP();
          })
        }>
        STOP
    </Button>

    {"  "}
    <Button
        data-testid="slid-manual-shot"
        icon={<CameraOutlined />}
        key="SHOT"
        loading={shotBusy}
        onClick={manualShot}>
        拍一張
    </Button>
    {shotErr ? <span data-testid="slid-manual-shot-err"
                     style={{ color:'#c33', fontSize:12, marginLeft:6 }}>{shotErr}</span> : null}

    <Divider style={{ margin:'8px 0' }}/>
    <Button key="comm-diag"
      data-testid="slid-comm-diag"
      loading={!!(commDiag && commDiag.running)}
      onClick={()=>runCommDiag(20)}>
      通訊診斷 / Comm Diagnosis
    </Button>
    {commDiag && (
      <pre data-testid="slid-comm-diag-result"
           data-status={commDiag.error ? "error" : commDiag.running ? "running" : "done"}
           data-n={commDiag.n} data-fails={commDiag.fails} data-total={commDiag.total}
           data-avg={commDiag.avg} data-p95={commDiag.p95} data-max={commDiag.max}
           style={{ fontSize:12, whiteSpace:'pre-wrap', marginTop:6,
                    background:'#f5f5f5', padding:8, borderRadius:4 }}>
        {commDiag.error ? ("錯誤: " + commDiag.error)
         : commDiag.running ? ("測試中... " + commDiag.i + "/" + commDiag.total
              + (commDiag.last!=null ? ("  最近往返 " + commDiag.last + "ms")
                 : commDiag.timeout ? "  (逾時)" : ""))
         : ("周邊往返延遲 (成功 " + commDiag.n + "/" + commDiag.total
              + (commDiag.fails ? (", 失敗 " + commDiag.fails) : "") + "):\n"
              + "  min " + commDiag.min + "ms   avg " + commDiag.avg + "ms   "
              + "p95 " + commDiag.p95 + "ms   max " + commDiag.max + "ms\n"
              + "  總耗時 " + commDiag.elapsed + "ms\n"
              + "  樣本(ms): " + (commDiag.samples||[]).join(', '))}
      </pre>
    )}

    {/* <Button
        icon={<BulbOutlined />}
        key="TAKE"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"BL_ON"},
            (ret)=>{
            },(e)=>console.log(e));
            api.send({"type":"Cam_Trigger"},
            (ret)=>{
            },(e)=>console.log(e));
            api.send({"type":"BL_OFF"},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
       SHOT
    </Button>
   */}
    <br/>
    {/* <Button
      icon={<SaveOutlined/>}
      key="testbtn"
      onClick={() => {

        ACT_WS_GET_OBJ((api)=>{
          api.machineSetupUpdate({pulse_sep_min:machineSetup.pulse_sep_min+1});
        })
      }}>SaveToFile</Button> */}


    <Button
      icon={<SaveOutlined/>}
      key="SaveToFile"
      onClick={() => {
        ACT_WS_GET_OBJ((api)=>{
          api.saveMachineSetupIntoFile();
        })
      }}>SaveToFile</Button>
      
    {_SETUP_UI}
    {/* The raw document stays, folded away: the editor shows the fields worth
        changing, and this is the one place that shows EVERYTHING the board
        reported -- including keys added to the firmware after this panel was
        last touched. */}
    <details style={{ marginTop:8 }}>
      <summary style={{ fontSize:12, cursor:'pointer' }}>板端設定原始 JSON</summary>
      <pre>{JSON.stringify(machineSetup,null,2)}</pre>
    </details>
  </>

  // useEffect(()=>{
  // },[])  



  return <>
    {_UI_EM_STOP_BRIF_INFO_UI}
    {_SIMPLE_CTRL_UI}
    {_UI_EM_STOP_UI}
  </>
}

let Z1_NLim=-110;//-119;
let Z1_PLim=112;//132-2;
let nozzelDist=31;

function pickOnGCodeArr(headIndex, pos_mm, speed_mmps,  pickPin_suck, pickPin_blow,pickup=true)
{
  let GCODE_Arr=[];

  let headPoseDown=0;
  if(headIndex==1)
  {
    pos_mm-=15;
    headPoseDown=Z1_PLim;
  }
  else if(headIndex==0)
  {
    pos_mm+=15;
    headPoseDown=Z1_NLim;
  }
  else
    return GCODE_Arr;


  GCODE_Arr.push("G01 Y"+pos_mm+" Z1_0 F"+speed_mmps);
  let pinPreTrigger=60;//early pick
  if(pickup==false)
  {
    pinPreTrigger=80;
  }
  //less means earlier

    
  GCODE_Arr.push("G01 Z1_"+headPoseDown*pinPreTrigger/100);
  GCODE_Arr.push("M42 P"+pickPin_suck+" S"+(pickup?1:0) );
  GCODE_Arr.push("M42 P"+pickPin_blow+" S"+(pickup?0:1) );
  GCODE_Arr.push("G01 Z1_"+headPoseDown);
  let pinKeepDelay_ms=10;
  GCODE_Arr.push("G04 P"+pinKeepDelay_ms);
  GCODE_Arr.push("G01 Z1_0");

  return GCODE_Arr;

}




function pickOnGCodeArrV2(headIndex, pos_mm, speed_mmps,  pickPin_suck, pickPin_blow,pickup=true,prelocating=false,locatingSpeed=NaN,locatingAcc=NaN)
{
  let GCODE_Arr=[];

  let headPoseDown=0;
  if(headIndex==1)
  {
    pos_mm-=nozzelDist;
    headPoseDown=Z1_PLim;
  }
  else if(headIndex==0)
  {
    pos_mm+=0;
    headPoseDown=Z1_NLim;
  }
  else
    return GCODE_Arr;

  let pinPreTrigger=60;//early pick
  if(pickup==false)
  {
    pinPreTrigger=80;
  }
  //less means earlier


  if(locatingSpeed!=locatingSpeed)locatingSpeed=speed_mmps;
  let locatingSpeed_CodeP=" F"+locatingSpeed.toFixed(2);
  let locatingAcc_CodeP=(locatingAcc==locatingAcc)?" ACC"+(locatingAcc*0.8).toFixed(2)+" DEA-"+locatingAcc.toFixed(2):"";
  

  pos_mm=pos_mm.toFixed(2);
  if(prelocating)
  {
    GCODE_Arr.push("G01 Y"+pos_mm+" Z1_"+(headPoseDown*pinPreTrigger/100).toFixed(2)+locatingSpeed_CodeP+locatingAcc_CodeP);  
  }
  else
  {
    GCODE_Arr.push("G01 Y"+pos_mm+" Z1_"+0+locatingSpeed_CodeP+locatingAcc_CodeP);
    GCODE_Arr.push("G04 P"+0);
    GCODE_Arr.push("G01 Z1_"+(headPoseDown*pinPreTrigger/100).toFixed(2)+" F"+speed_mmps);  
  }




    
  GCODE_Arr.push("M42 P"+pickPin_suck+" S"+(pickup?1:0) );
  // GCODE_Arr.push("M42 P"+pickPin_blow+" S"+(pickup?0:1) );
  GCODE_Arr.push("G01 Z1_"+headPoseDown+" F"+speed_mmps);
  let pinKeepDelay_ms=10;
  GCODE_Arr.push("G04 P"+pinKeepDelay_ms);
  // GCODE_Arr.push("M42 P"+pickPin_blow+" S0" );
  if(pickup)
    GCODE_Arr.push("G01 Z1_0"+" F"+speed_mmps+" ACC"+(locatingAcc*0.3).toFixed(2));//slow accleration pick up
  else 
    GCODE_Arr.push("G01 Z1_0"+" F"+speed_mmps);


  return GCODE_Arr;

}



function TESTGCODE1()
{

  let GCODE_Arr=[];
  let pos_mm=30;
  let posZ1_pul=30;
  let speed=350;

  // GCODE_Arr.push("G01 Y"+pos_mm+" Z1_"+posZ1_pul+" F"+speed);

  let i=0;
  let acc=1500;
  let segCount=400;
  for(i=0;i<segCount;i++)
  {
    let theta=7*2*Math.PI*i/segCount;
    
    GCODE_Arr.push(
    "G01 Y"+(pos_mm+100*i/segCount).toFixed(3)+
    " Z1_"+(97*   Math.pow(    Math.cos(theta) ,3  )   ).toFixed(3)+" F"+speed+" ACC"+acc+ " DEA-"+acc);

  }


  
  for(i=0;i<segCount;i++)
  {
    let theta=7*2*Math.PI*i/segCount;
    
    GCODE_Arr.push(
    "G01 Y"+(pos_mm+100*(segCount-1-i)/segCount).toFixed(3)+
    " Z1_"+(97*   Math.pow(    Math.cos(theta) ,3  )   ).toFixed(3)+" F"+speed+" ACC"+acc+ " DEA-"+acc);

  }


  return GCODE_Arr;

}



export function CNC_UI({UI_INSP_Count=false})
{
  
  let _cur = useRef({isSendWaiting:false,gcodeSeq:[],
  
  
  });
  let _this=_cur.current;

  const dispatch = useDispatch();
  
  const DICT = useSelector(state => state.UIData.DICT);
  const CNC_API_ID = useSelector(state => state.ConnInfo.CNC_API_ID);
  
  const CNC_API_ID_CONN_INFO = usePerifConn(useSelector(state => state.ConnInfo.CNC_API_ID));

  const ACT_WS_GET_OBJ= (callback)=>callback(getPerifAPI(CNC_API_ID));

  let PIN_OUT=[ 25,26,32,33];

  const [machineInfo, setMachineInfo] = useState({
    Y:0,Z1_:0,
    P0:false,
    P1:false,
    P2:false,
    P3:false,
  });
  let machineSetup=CNC_API_ID_CONN_INFO.machineSetup;

  function pushInSendGCodeQ()
  {
    if(_this.isSendWaiting==true || _this.gcodeSeq.length==0)
    {
      return;
    }
    const gcode = _this.gcodeSeq.shift();
    if(gcode==undefined || gcode==null)return;
    _this.isSendWaiting=true;
    ACT_WS_GET_OBJ((api)=>{
      api.send({"type":"GCODE","code":gcode},
      (ret)=>{
        _this.isSendWaiting=false;
        pushInSendGCodeQ(_this.gcodeSeq);

      },(e)=>console.log(e));
    })
  }


  return<>
    <Button
      icon={<BulbOutlined />}
        key="Pin2_OUTPUT"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"PIN_CONF","pin":2,"mode":1},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
        pin2 OUTPUT
    </Button>

    
    <Button
        key="L_ON"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"PIN_CONF","pin":2,"output":1},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
        ON
    </Button>

    
    <Button
        key="L_OFF"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"PIN_CONF","pin":2,"output":0},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
       OFF
    </Button>
  
    <br/>
    <Button
      icon={<SaveOutlined/>}
      key="testbtn"
      onClick={() => {

        ACT_WS_GET_OBJ((api)=>{
          api.machineSetupUpdate({pulse_sep_min:machineSetup.pulse_sep_min+1});
        })
      }}>SaveToFile</Button>


    <Button
      icon={<SaveOutlined/>}
      key="SaveToFile"
      onClick={() => {
        ACT_WS_GET_OBJ((api)=>{
          api.saveMachineSetupIntoFile();
        })
      }}>SaveToFile</Button>
      
    <pre>{JSON.stringify(machineSetup,null,2)}</pre>



    <Button
        key="HOME"
        onClick={() =>
          ACT_WS_GET_OBJ((api)=>{
            api.send({"type":"GCODE","code":"G28"},
            (ret)=>{
            },(e)=>console.log(e));
          })
        }>
       HOME
    </Button>

    
    <Button
        key="TGo1"
        onClick={() =>{

          


          let gcodeArr=[];
          
          _this.gcodeSeq.push("G90");//abs pos
          gcodeArr = gcodeArr.concat(TESTGCODE1());
          _this.gcodeSeq=_this.gcodeSeq.concat(gcodeArr);
          pushInSendGCodeQ();
        }}>
       TGo1
    </Button>
    
    <Button
        key="Go1"
        onClick={() =>{

          



          let hspeed=320;
          let sspeed=300;

          let pitch=4.9;
          let gcodeArr=[];
          
          _this.gcodeSeq.push("G90");//abs pos
          let i=0;
          let pos=20;
          gcodeArr = gcodeArr.concat(pickOnGCodeArr(0,pos+pitch*(i+0),sspeed, PIN_OUT[0],PIN_OUT[1],true));
          _this.gcodeSeq=_this.gcodeSeq.concat(gcodeArr);
          pushInSendGCodeQ();
        }}>
       Go1
    </Button>
    {"   "}
    <Button
        key="Go2"
        onClick={() =>{

          



          let hspeed=330;
          let sspeed=330;

          hspeed=sspeed=20;
          let pitch=49/10.0;
          let gcodeArr=[];
          
          _this.gcodeSeq.push("G90");//abs pos
          let i;
          for(i=0;i<5;i++)
          {
            let pos=20;
            gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(1,pos+pitch*(i+5),sspeed, PIN_OUT[2],PIN_OUT[3],true));
            gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(0,pos+pitch*(i+0),sspeed, PIN_OUT[0],PIN_OUT[1],true));
            // pos=200;
            // gcodeArr = gcodeArr.concat(pickOnGCodeArr2(0,pos+pitch*0,hspeed, PIN_OUT[0],PIN_OUT[1],false));
            // gcodeArr = gcodeArr.concat(pickOnGCodeArr2(1,pos+pitch*0,hspeed, PIN_OUT[2],PIN_OUT[3],false));
  
          }
          _this.gcodeSeq=_this.gcodeSeq.concat(gcodeArr);
          pushInSendGCodeQ();
        }}>
       Go2
    </Button>
    <Button
        key="GoF"
        onClick={() =>{

          



          let hspeed=300;
          let sspeed=300;

          let pitch=5.5;
          let gcodeArr=[];
          

          let positionLocatingSpeed=300;
          _this.gcodeSeq.push("G90");//abs pos
          let i;
          for(i=0;i<5;i++)
          {
            let pos=340.8;
            let initSpeed=(i!=0)?positionLocatingSpeed:(positionLocatingSpeed*0.7);

            gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(1,pos+pitch*(i+5),sspeed, PIN_OUT[2],PIN_OUT[3],true,false,initSpeed,2000));
            gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(0,pos+pitch*(i+0),sspeed, PIN_OUT[0],PIN_OUT[1],true));
            pos=152;
            gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(0,pos            ,hspeed, PIN_OUT[0],PIN_OUT[1],true,true,initSpeed,2000));
            gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(1,pos            ,hspeed, PIN_OUT[2],PIN_OUT[3],true,true));
            // pos=150;
            pos=0;
            // gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(0,pos,hspeed, PIN_OUT[0],PIN_OUT[1],false,true));
            // gcodeArr = gcodeArr.concat(pickOnGCodeArrV2(1,pos,hspeed, PIN_OUT[2],PIN_OUT[3],false,true));
            gcodeArr.push("G01 Y"+(pos-15.2).toFixed(2)+" F"+sspeed);

            
            gcodeArr.push("M42 P"+PIN_OUT[2]+" S0");
            gcodeArr.push("M42 P"+PIN_OUT[0]+" S0");
            gcodeArr.push("G04 P30");
  
          }
          _this.gcodeSeq=_this.gcodeSeq.concat(gcodeArr);
          pushInSendGCodeQ();
        }}>
       GoFull
    </Button>


    <pre>{JSON.stringify(machineInfo)}</pre>
    <Button
        key="Y+"
        onClick={() =>{
          let _machineInfo={...machineInfo,Y:machineInfo.Y+1};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Y+
    </Button>
    <Button
        key="Y+.1"
        onClick={() =>{
          let _machineInfo={...machineInfo,Y:Math.round((machineInfo.Y+0.1)*100)/100};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       +
    </Button>
    <Button
        key="Y-.1"
        onClick={() =>{
          let _machineInfo={...machineInfo,Y:Math.round((machineInfo.Y-0.1)*100)/100};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       -
    </Button>

    
    <Button
        key="Y-"
        onClick={() =>{
          
          let _machineInfo={...machineInfo,Y:machineInfo.Y-1};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Y-
    </Button>
    
    <Button
        key="Y+10"
        onClick={() =>{
          let _machineInfo={...machineInfo,Y:machineInfo.Y+10};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+100);
          pushInSendGCodeQ();
        }}>
       Y+10
    </Button>

    
    <Button
        key="Y-10"
        onClick={() =>{
          
          let _machineInfo={...machineInfo,Y:machineInfo.Y-10};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+100);
          pushInSendGCodeQ();
        }}>
       Y-10
    </Button>

    <br/>
    <Button
        key="Y-SP"
        onClick={() =>{
          
          let _machineInfo={...machineInfo,Y:Math.round((machineInfo.Y-nozzelDist)*100)/100};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Y-SP
    </Button>
    <Button
        key="Y+SP"
        onClick={() =>{
          
          let _machineInfo={...machineInfo,Y:Math.round((machineInfo.Y+nozzelDist)*100)/100};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Y"+_machineInfo.Y +" Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Y+SP
    </Button>

    
    {"          "}
    <Button
        key="Z1_+"
        onClick={() =>{
          let _machineInfo={...machineInfo,Z1_:machineInfo.Z1_+1};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Z1_+
    </Button>
    <Button
        key="Z1_-"
        onClick={() =>{
          let _machineInfo={...machineInfo,Z1_:machineInfo.Z1_-1};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Z1_-
    </Button>


    <br/>
    {[0,1,2,3].map(pidx=><Button
        key={"P"+pidx}
        onClick={() =>{
          let pinIdx=pidx;
          let PinKey="P"+pinIdx;
          let _machineInfo={...machineInfo};
          _machineInfo[PinKey]=!_machineInfo[PinKey];
          setMachineInfo(_machineInfo);
          let code = "M42 P"+PIN_OUT[pinIdx]+" S"+(_machineInfo[PinKey]?0:1);
          _this.gcodeSeq.push(code);
          pushInSendGCodeQ();
        }}>
       P{pidx}
    </Button>)}
    

    <br/>
    <Button
        key="Z1_PLim"
        onClick={() =>{
          let _machineInfo={...machineInfo,Z1_:Z1_PLim};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Z1_"+0+" F"+20);
          _this.gcodeSeq.push("G04 P"+200);
          _this.gcodeSeq.push("G01 Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Z1_{Z1_PLim}
    </Button>
    <Button
        key="Z1_Zero"
        onClick={() =>{
          let _machineInfo={...machineInfo,Z1_:0};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Z1_0
    </Button>
    <Button
        key="Z1_NLim"
        onClick={() =>{
          let _machineInfo={...machineInfo,Z1_:Z1_NLim};
          setMachineInfo(_machineInfo);
          _this.gcodeSeq.push("G01 Z1_"+0+" F"+20);
          _this.gcodeSeq.push("G04 P"+200);
          _this.gcodeSeq.push("G01 Z1_"+_machineInfo.Z1_+" F"+20);
          pushInSendGCodeQ();
        }}>
       Z1_{Z1_NLim}
    </Button>
  </>

}
